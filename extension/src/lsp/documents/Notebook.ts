/**
 * Sends notebook cells to a Python language server in dependency order.
 * @module
 */
import {
  Effect,
  Equal,
  FiberMap,
  HashMap,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as vscode from "vscode";
import * as Lsp from "vscode-languageserver-protocol";

import * as Analysis from "../../binding/notebook/Analysis.ts";
import * as OpenNotebooks from "../../binding/notebook/OpenNotebooks.ts";
import * as Projection from "../../binding/notebook/Projection.ts";
import { LanguageId, NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import type * as Connection from "../client/Connection.ts";
import * as Documents from "../client/Documents.ts";

interface SyncedNotebook {
  readonly sourceMap: Documents.SourceMap;
  readonly version: number;
  readonly cells: ReadonlyMap<string, vscode.TextDocument>;
}

// VS Code serializes a Range as an array. LSP expects named start and end positions.
function toServer(
  document: vscode.TextDocument,
  range?: vscode.Range,
): Lsp.Location {
  const start = range?.start ?? document.positionAt(0);
  const end = range?.end ?? document.lineAt(document.lineCount - 1).range.end;
  return Lsp.Location.create(
    document.uri.toString(),
    Lsp.Range.create(start, end),
  );
}

/** Builds the server's view of the notebook from one analyzed snapshot. */
function toDidOpenParams(
  notebook: vscode.NotebookDocument,
  snapshot: Analysis.Snapshot,
): Lsp.DidOpenNotebookDocumentParams {
  const cells: Lsp.NotebookCell[] = [];
  const cellTextDocuments: Lsp.TextDocumentItem[] = [];

  for (const cellSnapshot of Projection.fromSnapshot(snapshot)) {
    const cell = cellSnapshot.cell;
    const uri = cell.document.uri.toString();
    const languageId = cell.document.languageId;

    cells.push(Lsp.NotebookCell.create(cell.kind, uri));
    cellTextDocuments.push({
      uri,
      // The extension uses `mo-python` to avoid duplicate providers in VS Code.
      languageId: languageId === LanguageId.Python ? "python" : languageId,
      version: cellSnapshot.version,
      text: cellSnapshot.code,
    });
  }

  return {
    notebookDocument: {
      uri: notebook.uri.toString(),
      notebookType: notebook.notebookType,
      version: notebook.version,
      cells,
    },
    cellTextDocuments,
  };
}

/** Compares the latest snapshot with the cells last sent to the server. */
function toDidChangeParams(
  previousCells: readonly Lsp.TextDocumentItem[],
  nextNotebook: Lsp.DidOpenNotebookDocumentParams,
): Lsp.DidChangeNotebookDocumentParams | undefined {
  const nextCells = nextNotebook.cellTextDocuments;
  const previousByUri = new Map(previousCells.map((cell) => [cell.uri, cell]));
  const cellChanges: NonNullable<Lsp.NotebookDocumentChangeEvent["cells"]> = {};

  if (
    previousCells.length !== nextCells.length ||
    nextCells.some((cell, index) => previousCells[index].uri !== cell.uri)
  ) {
    // Replace the cell list in one edit. A moved cell keeps its text document open.
    const nextUris = new Set(nextCells.map((cell) => cell.uri));
    cellChanges.structure = {
      array: {
        start: 0,
        deleteCount: previousCells.length,
        cells: nextNotebook.notebookDocument.cells,
      },
      didOpen: nextCells.filter((cell) => !previousByUri.has(cell.uri)),
      didClose: previousCells
        .filter((cell) => !nextUris.has(cell.uri))
        .map((cell) => ({ uri: cell.uri })),
    };
  }

  // Analysis can combine several edits. Send the full text of each changed cell.
  for (const cell of nextCells) {
    const previousCell = previousByUri.get(cell.uri);
    if (
      previousCell &&
      (previousCell.version !== cell.version || previousCell.text !== cell.text)
    ) {
      cellChanges.textContent ??= [];
      cellChanges.textContent.push({
        document: { uri: cell.uri, version: cell.version },
        changes: [{ text: cell.text }],
      });
    }
  }

  if (!cellChanges.structure && !cellChanges.textContent) {
    return undefined;
  }

  return {
    notebookDocument: {
      uri: nextNotebook.notebookDocument.uri,
      version: nextNotebook.notebookDocument.version,
    },
    change: { cells: cellChanges },
  };
}

/**
 * Shares analysis across servers and synchronizes notebooks per connection.
 *
 * Start synchronization after subscribing to diagnostics. A server can publish
 * its first report as soon as it receives an open notebook.
 */
export const layer = Layer.effect(
  Documents.Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const notebooks = yield* OpenNotebooks.Service;

    const synchronize = Effect.fn("Notebook.synchronize")(function* (
      connection: Connection.Interface,
    ) {
      // Each server can be at a different point in the shared analysis stream.
      const syncedSnapshots = yield* SubscriptionRef.make(
        HashMap.empty<vscode.NotebookDocument, SyncedNotebook>(),
      );

      const syncNotebook = Effect.fnUntraced(
        function* (notebook: vscode.NotebookDocument) {
          // VS Code can reopen the same URI as a different notebook.
          const notebookKey = Equal.byReferenceUnsafe(notebook);
          let sent: Lsp.DidOpenNotebookDocumentParams | undefined;

          // Finish the write before releasing waiting requests or sending `didClose`.
          const sendSnapshot = Effect.fnUntraced(function* (
            snapshot: Analysis.Snapshot,
          ) {
            const nextNotebook = toDidOpenParams(notebook, snapshot);
            if (!sent) {
              yield* connection.notify(
                Lsp.DidOpenNotebookDocumentNotification.type,
                nextNotebook,
              );
              sent = nextNotebook;
            } else {
              const changeParams = toDidChangeParams(
                sent.cellTextDocuments,
                nextNotebook,
              );
              if (changeParams) {
                yield* connection.notify(
                  Lsp.DidChangeNotebookDocumentNotification.type,
                  changeParams,
                );
                sent = nextNotebook;
              }
            }

            const cells = new Map(
              snapshot.cells.map((source) => [
                source.cell.document.uri.toString(),
                source.cell.document,
              ]),
            );
            const version = sent.notebookDocument.version;
            const synced: SyncedNotebook = {
              version,
              cells,
              // Reordering preserves positions. A notebook action can edit
              // several cells, but every edit must belong to this snapshot.
              sourceMap: {
                isCurrent: () =>
                  !notebook.isClosed &&
                  (notebook.version === version ||
                    Analysis.isCurrent(notebook, snapshot)),
                toServer,
                toEditor(uri, range) {
                  const document = cells.get(uri);
                  if (!document) {
                    return Option.none();
                  }

                  return Option.some({
                    uri: document.uri,
                    range: new code.Range(
                      range.start.line,
                      range.start.character,
                      range.end.line,
                      range.end.character,
                    ),
                  });
                },
              },
            };
            yield* SubscriptionRef.update(
              syncedSnapshots,
              HashMap.set(notebookKey, synced),
            );
          }, Effect.uninterruptible);

          const closeNotebook = Effect.gen(function* () {
            yield* SubscriptionRef.update(
              syncedSnapshots,
              HashMap.remove(notebookKey),
            );
            if (sent) {
              yield* connection.notify(
                Lsp.DidCloseNotebookDocumentNotification.type,
                {
                  notebookDocument: { uri: notebook.uri.toString() },
                  cellTextDocuments: sent.cellTextDocuments.map((cell) => ({
                    uri: cell.uri,
                  })),
                },
              );
            }
          });

          yield* notebooks
            .observeAnalysis(notebook)
            .pipe(
              Stream.interruptWhen(connection.closed),
              Stream.runForEach(sendSnapshot),
              Effect.ensuring(closeNotebook.pipe(Effect.ignore({ log: true }))),
            );
        },
        Effect.ignore({ log: true }),
      );

      const watchers = yield* FiberMap.make<vscode.NotebookDocument>();
      yield* code.workspace.watchNotebooks(NOTEBOOK_TYPE, {
        opened: (notebook) =>
          FiberMap.run(
            watchers,
            Equal.byReferenceUnsafe(notebook),
            syncNotebook(notebook),
          ).pipe(Effect.asVoid),
        // The analysis stream already delivers edits.
        changed: () => Effect.void,
        closed: (notebook) =>
          FiberMap.remove(watchers, Equal.byReferenceUnsafe(notebook)),
      });

      const resolveDocument = Effect.fn("Notebook.resolveDocument")(function* (
        uri: string,
        version?: number,
      ) {
        const snapshots = yield* SubscriptionRef.get(syncedSnapshots);
        for (const synced of HashMap.values(snapshots)) {
          const document = synced.cells.get(uri);
          if (!document) {
            continue;
          }

          // Ruff pairs cell URIs with the version of the notebook we sent.
          // The editor can already have newer source while analysis catches up.
          if (
            document.isClosed ||
            (version !== undefined && version !== synced.version) ||
            !synced.sourceMap.isCurrent()
          ) {
            return Option.none();
          }
          return Option.some({ document, sourceMap: synced.sourceMap });
        }
        return Option.none();
      });

      const waitForSync = Effect.fn("Notebook.waitForSync")(function* (
        cellDocument: vscode.TextDocument,
      ) {
        const requestedVersion = cellDocument.version;
        const containsDocument = (notebook: vscode.NotebookDocument) =>
          notebook.getCells().some((cell) => cell.document === cellDocument);
        const notebook = (yield* notebooks.list).find(containsDocument);
        if (!notebook) {
          return Option.none();
        }

        const notebookKey = Equal.byReferenceUnsafe(notebook);

        // An edit to the requested cell invalidates the request. For edits to
        // other cells, keep waiting until the whole notebook is current.
        return yield* SubscriptionRef.changes(syncedSnapshots).pipe(
          Stream.takeWhile(
            () =>
              !notebook.isClosed &&
              cellDocument.version === requestedVersion &&
              containsDocument(notebook),
          ),
          Stream.map((snapshots) => HashMap.get(snapshots, notebookKey)),
          Stream.filter(Option.isSome),
          Stream.map((synced) => synced.value.sourceMap),
          Stream.filter((sourceMap) => sourceMap.isCurrent()),
          Stream.interruptWhen(connection.closed),
          Stream.timeout("5 seconds"),
          Stream.runHead,
        );
      });

      return {
        selector: [
          { notebookType: NOTEBOOK_TYPE, language: LanguageId.Python },
        ],
        resolveDocument,
        waitForSync,
      };
    });

    return Documents.Service.of({
      onBuildClientCapabilities(draft) {
        draft.notebookDocument ??= { synchronization: {} };
      },
      synchronize,
    });
  }),
);
