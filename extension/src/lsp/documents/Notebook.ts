/**
 * Sends notebook cells to a Python language server in dependency order.
 * @module
 */
import * as NodePath from "node:path";

import {
  Effect,
  Equal,
  FiberMap,
  HashMap,
  Layer,
  Option,
  PubSub,
  RcMap,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as vscode from "vscode";
import * as Lsp from "vscode-languageserver-protocol";

import * as Analysis from "../../binding/notebook/Analysis.ts";
import * as OpenNotebooks from "../../binding/notebook/OpenNotebooks.ts";
import * as Projection from "../../binding/notebook/Projection.ts";
import * as PythonSource from "../../binding/notebook/PythonSource.ts";
import { LanguageId, NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import type * as Connection from "../client/Connection.ts";
import * as Documents from "../client/Documents.ts";

interface SyncedNotebook {
  readonly sourceMap: Documents.SourceMap;
  readonly notebookVersion: number;
  readonly cells: ReadonlyMap<string, vscode.TextDocument>;
}

/** Records the revision when the notebook's set of generated tags last changed. */
interface TagSet {
  readonly signature: string;
  readonly revision: number;
}

/** Builds the server documents and their source map from the same analysis. */
function projectNotebook(
  code: VsCode.Interface,
  notebook: vscode.NotebookDocument,
  snapshot: Analysis.Snapshot,
  revision?: number,
  previous?: TagSet,
) {
  const cells: Lsp.NotebookCell[] = [];
  const cellTextDocuments: Lsp.TextDocumentItem[] = [];
  const documents = new Map<string, vscode.TextDocument>();
  const serverUris = new Map<vscode.TextDocument, string>();
  const uriByTag = new Map<string, string>();

  // Pyrefly can omit the version on diagnostics, so the URI must identify
  // both the cell text and the tags needed to read the message. Replace
  // only the edited cell's URI unless the set of tags changes.
  let sources:
    | ReadonlyMap<vscode.TextDocument, PythonSource.ProjectedCell>
    | undefined;
  let tagSet: TagSet | undefined;
  if (revision !== undefined) {
    const projection = PythonSource.fromSnapshot(snapshot);
    sources = projection.sources;
    const { signature } = projection;
    tagSet =
      previous?.signature === signature ? previous : { signature, revision };
  }

  for (const input of Projection.fromSnapshot(snapshot)) {
    const { cell, version } = input;
    const document = cell.document;
    const uri = tagSet
      ? `${document.uri.toString()}-${tagSet.revision}-${version}`
      : document.uri.toString();
    const languageId = document.languageId;
    const source = sources?.get(document);
    if (source?.tag) uriByTag.set(source.tag, uri);
    serverUris.set(document, uri);
    documents.set(uri, document);
    cells.push(Lsp.NotebookCell.create(cell.kind, uri));
    cellTextDocuments.push({
      uri,
      // The extension uses `mo-python` to avoid duplicate providers in VS Code.
      languageId: languageId === LanguageId.Python ? "python" : languageId,
      version,
      text: source?.text ?? input.code,
    });
  }

  const params: Lsp.DidOpenNotebookDocumentParams = {
    notebookDocument: {
      uri: notebook.uri.toString(),
      notebookType: notebook.notebookType,
      version: notebook.version,
      cells,
    },
    cellTextDocuments,
  };

  function toEditorRange(uri: string, range: Lsp.Range) {
    const document = documents.get(uri);
    const { start, end } =
      (document && sources?.get(document)?.toEditorRange(range)) ?? range;
    return new code.Range(start.line, start.character, end.line, end.character);
  }

  const sourceMap: Documents.SourceMap = {
    toEditorRange,
    ...PythonSource.makeNameMap(uriByTag),
    isCurrent: () =>
      !notebook.isClosed &&
      (notebook.version === params.notebookDocument.version ||
        Analysis.isCurrent(notebook, snapshot)),
    toServer(document, range) {
      const uri = serverUris.get(document) ?? document.uri.toString();
      // VS Code serializes ranges as arrays. LSP requires named endpoints.
      const selection = Lsp.Range.create(
        range?.start ?? document.positionAt(0),
        range?.end ?? document.lineAt(document.lineCount - 1).range.end,
      );
      return Lsp.Location.create(
        uri,
        sources?.get(document)?.toServerRange(selection) ?? selection,
      );
    },
    toEditor(uri, range) {
      const target =
        documents.get(uri)?.uri ??
        (uri.startsWith("file:") ? code.Uri.parse(uri) : undefined);
      return target
        ? Option.some({ uri: target, range: toEditorRange(uri, range) })
        : Option.none();
    },
  };
  return { params, documents, sourceMap, tagSet };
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
const make = (mode: "original" | "typeChecker") =>
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const notebooks = yield* OpenNotebooks.Service;

    const synchronize = Effect.fn("Notebook.synchronize")(function* (
      connection: Connection.Interface,
      folders: readonly Lsp.WorkspaceFolder[],
    ) {
      // Each server can be at a different point in the shared analysis stream.
      let revision = 0;
      const syncedSnapshots = yield* SubscriptionRef.make(
        HashMap.empty<vscode.NotebookDocument, SyncedNotebook>(),
      );
      // One pending signal is enough. Readers use the latest synchronized map.
      const documentChanges = yield* PubSub.sliding<void>(1);

      // ty suppresses diagnostics outside its workspace. Share a server-only
      // folder for notebooks opened outside the workspace. Release it when the
      // last notebook in the directory closes.
      const additionalFolders = yield* RcMap.make({
        lookup: (directory: string) => {
          const folder = {
            name: NodePath.basename(directory),
            uri: code.Uri.file(directory).toString(),
          };
          const change = Lsp.DidChangeWorkspaceFoldersNotification.type;
          return Effect.acquireRelease(
            connection.notify(change, {
              event: { added: [folder], removed: [] },
            }),
            () =>
              connection
                .notify(change, { event: { added: [], removed: [folder] } })
                .pipe(Effect.ignore({ log: true })),
          );
        },
      });

      const syncNotebook = Effect.fnUntraced(
        function* (notebook: vscode.NotebookDocument) {
          if (
            mode === "typeChecker" &&
            notebook.uri.scheme === "file" &&
            connection.capabilities.workspace?.workspaceFolders
              ?.changeNotifications &&
            !folders.some((folder) =>
              notebook.uri.toString().startsWith(folder.uri + "/"),
            )
          ) {
            yield* RcMap.get(
              additionalFolders,
              NodePath.dirname(notebook.uri.fsPath),
            );
          }
          // VS Code can reopen the same URI as a different notebook.
          const notebookKey = Equal.byReferenceUnsafe(notebook);
          let sent: ReturnType<typeof projectNotebook> | undefined;

          // Finish the write before releasing waiting requests or sending `didClose`.
          const sendSnapshot = Effect.fnUntraced(function* (
            snapshot: Analysis.Snapshot,
          ) {
            const next = projectNotebook(
              code,
              notebook,
              snapshot,
              mode === "typeChecker" ? ++revision : undefined,
              sent?.tagSet,
            );
            const previouslySent = sent;
            if (!sent) {
              yield* connection.notify(
                Lsp.DidOpenNotebookDocumentNotification.type,
                next.params,
              );
              sent = next;
            } else {
              const changeParams = toDidChangeParams(
                sent.params.cellTextDocuments,
                next.params,
              );
              if (changeParams) {
                yield* connection.notify(
                  Lsp.DidChangeNotebookDocumentNotification.type,
                  changeParams,
                );
                sent = next;
              }
            }

            const synced: SyncedNotebook = {
              notebookVersion: sent.params.notebookDocument.version,
              cells: next.documents,
              sourceMap: next.sourceMap,
            };
            yield* SubscriptionRef.update(
              syncedSnapshots,
              HashMap.set(notebookKey, synced),
            );
            // VS Code already requests tokens on open. After an edit, publish
            // only once the new map is ready for requests.
            if (previouslySent && sent !== previouslySent) {
              yield* PubSub.publish(documentChanges, undefined);
            }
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
                  cellTextDocuments: sent.params.cellTextDocuments.map(
                    (cell) => ({
                      uri: cell.uri,
                    }),
                  ),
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
        Effect.scoped,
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

          // Ruff reports notebook versions. Type checkers report cell versions.
          const expectedVersion =
            mode === "typeChecker" ? document.version : synced.notebookVersion;
          if (
            document.isClosed ||
            (version !== undefined && version !== expectedVersion) ||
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
        changes: Stream.fromPubSub(documentChanges),
        resolveDocument,
        waitForSync,
      };
    });

    return Documents.Service.of({
      onBuildClientCapabilities(draft) {
        if (mode === "typeChecker") {
          draft.workspace ??= {};
          draft.workspace.workspaceFolders = true;
        }
        draft.notebookDocument ??= { synchronization: {} };
      },
      synchronize,
    });
  });

/** Preserves the original text and URIs for Ruff. */
export const layer = Layer.effect(Documents.Service, make("original"));

/**
 * Gives type checkers a distinct spelling for each cell's local names.
 *
 * Cells keep their own line numbers. Use the session's source map to
 * translate columns, cell URIs, and names in server responses.
 */
export const layerForTypeCheckers = Layer.effect(
  Documents.Service,
  make("typeChecker"),
);
