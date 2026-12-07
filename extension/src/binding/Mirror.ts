/**
 * Keeps the host's document a mirror of each open VS Code notebook.
 *
 * VS Code owns cells, their order and the app config. When a marimo
 * notebook opens, the host gets a notebook for it; every change VS Code
 * reports replaces the host's document with the notebook's whole state,
 * which the host diffs by cell id. When the notebook closes, the host
 * removes it and stops its kernel.
 *
 * A remote `notebook.edit` does not change the host's document directly.
 * The host asks for it here, it is applied as a `WorkspaceEdit`, and the
 * mirror then sends the result with the edit's request id, so the host
 * publishes it as that request's change. A remote `notebook.save` is VS
 * Code's own save.
 *
 * Cells read from a file carry marimo's ids in their metadata. A cell made
 * in VS Code, or a copy of one, gets a new id for as long as it is open.
 */
import * as NodePath from "node:path";

import {
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../constants.ts";
import * as Bridge from "../host/Bridge.ts";
import * as Constants from "../platform/Constants.ts";
import * as VsCode from "../platform/VsCode.ts";
import { cellMetadata, notebookMetadata } from "./Serializer.ts";

export interface Interface {
  /** The open marimo notebooks, by the host's notebook id. */
  readonly notebooks: SubscriptionRef.SubscriptionRef<
    ReadonlyMap<string, vscode.NotebookDocument>
  >;
  readonly idOf: (document: vscode.NotebookDocument) => Option.Option<string>;
  /** The host's id of each cell, in order. */
  readonly cellIds: (
    document: vscode.NotebookDocument,
  ) => ReadonlyArray<string>;
  /** Sends the document's state now, as before a run it must not race. */
  readonly sync: (document: vscode.NotebookDocument) => Effect.Effect<void>;
}

/** Whether a change touched what the host mirrors, not only outputs. */
const mirrored = (event: vscode.NotebookDocumentChangeEvent) =>
  event.contentChanges.length > 0 ||
  event.metadata !== undefined ||
  event.cellChanges.some(
    (change) => change.document !== undefined || change.metadata !== undefined,
  );

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Mirror",
) {}

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** A new id in marimo's style: four letters, unused in `taken`. */
const freshId = (taken: ReadonlySet<string>) => {
  for (;;) {
    let id = "";
    for (let i = 0; i < 4; i++) {
      id += LETTERS[Math.floor(Math.random() * LETTERS.length)];
    }
    if (!taken.has(id)) return id;
  }
};

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const bridge = yield* Bridge.Service;
    const { LanguageId } = yield* Constants.Service;

    const notebooks = yield* SubscriptionRef.make<
      ReadonlyMap<string, vscode.NotebookDocument>
    >(new Map());
    const ids = new WeakMap<vscode.NotebookDocument, string>();
    const minted = new WeakMap<vscode.NotebookCell, string>();
    // Notebooks whose change events belong to an edit the host asked for.
    const applying = new Set<vscode.NotebookDocument>();

    const cellIds = (document: vscode.NotebookDocument) => {
      const seen = new Set<string>();
      return document.getCells().map((cell) => {
        const recorded = Option.map(cellMetadata(cell.metadata), (m) => m.id);
        let id =
          Option.isSome(recorded) && !seen.has(recorded.value)
            ? recorded.value
            : minted.get(cell);
        if (id === undefined || seen.has(id)) {
          id = freshId(seen);
          minted.set(cell, id);
        }
        seen.add(id);
        return id;
      });
    };

    const contentsOf = (document: vscode.NotebookDocument): Bridge.Contents => {
      const order = cellIds(document);
      return {
        cells: document.getCells().map((cell, index) => {
          const metadata = cellMetadata(cell.metadata);
          return {
            id: order[index],
            code: cell.document.getText(),
            name: Option.match(metadata, {
              onNone: () => "_",
              onSome: (m) => m.name,
            }),
            config: Option.match(metadata, {
              onNone: () => ({}),
              onSome: (m) => m.config,
            }),
          };
        }),
        app_config: notebookMetadata(document.metadata).app_config,
      };
    };

    const idOf = (document: vscode.NotebookDocument) =>
      Option.fromNullishOr(ids.get(document));

    const opened = Effect.fn("Mirror.opened")(function* (
      document: vscode.NotebookDocument,
    ) {
      if (document.notebookType !== NOTEBOOK_TYPE || ids.has(document)) return;
      const path = document.uri.scheme === "file" ? document.uri.fsPath : null;
      const id = yield* bridge.open({
        path,
        name: NodePath.basename(document.uri.path),
        contents: contentsOf(document),
      });
      ids.set(document, id);
      yield* SubscriptionRef.update(notebooks, (map) =>
        new Map(map).set(id, document),
      );
      yield* Effect.logInfo("Opened a notebook in the host").pipe(
        Effect.annotateLogs({ notebookId: id, uri: document.uri.toString() }),
      );
    });

    const closed = Effect.fn("Mirror.closed")(function* (
      document: vscode.NotebookDocument,
    ) {
      const id = ids.get(document);
      if (id === undefined) return;
      ids.delete(document);
      yield* SubscriptionRef.update(notebooks, (map) => {
        const next = new Map(map);
        next.delete(id);
        return next;
      });
      yield* bridge.close(id);
    });

    const changed = Effect.fn("Mirror.changed")(function* (
      document: vscode.NotebookDocument,
    ) {
      const id = ids.get(document);
      if (id === undefined || applying.has(document)) return;
      yield* bridge.replace(id, contentsOf(document));
    });

    const cellData = (cell: Bridge.Cell) => {
      const data = new code.NotebookCellData(
        code.NotebookCellKind.Code,
        cell.code,
        LanguageId.Python,
      );
      data.metadata = { id: cell.id, name: cell.name, config: cell.config };
      return data;
    };

    /**
     * Builds the edit that makes `document` hold `contents`.
     *
     * Cells that keep their place keep their outputs, and only their text or
     * metadata changes. Between the kept prefix and suffix, cells are
     * replaced.
     */
    const editFor = (
      document: vscode.NotebookDocument,
      contents: Bridge.Contents,
    ) => {
      const edit = new code.WorkspaceEdit();
      const cells = document.getCells();
      const current = cellIds(document);
      const target = contents.cells;
      let start = 0;
      while (
        start < current.length &&
        start < target.length &&
        current[start] === target[start].id
      ) {
        start++;
      }
      let end = 0;
      while (
        end < current.length - start &&
        end < target.length - start &&
        current[current.length - 1 - end] === target[target.length - 1 - end].id
      ) {
        end++;
      }
      const notebookEdits: vscode.NotebookEdit[] = [];
      const kept = [
        ...Array.from({ length: start }, (_, i) => [i, i] as const),
        ...Array.from(
          { length: end },
          (_, i) =>
            [current.length - end + i, target.length - end + i] as const,
        ),
      ];
      for (const [from, to] of kept) {
        const cell = cells[from];
        const wanted = target[to];
        const text = cell.document.getText();
        if (text !== wanted.code) {
          edit.replace(
            cell.document.uri,
            new code.Range(
              cell.document.positionAt(0),
              cell.document.positionAt(text.length),
            ),
            wanted.code,
          );
        }
        const metadata = cellMetadata(cell.metadata);
        if (
          Option.isNone(metadata) ||
          metadata.value.id !== wanted.id ||
          metadata.value.name !== wanted.name ||
          JSON.stringify(metadata.value.config) !==
            JSON.stringify(wanted.config)
        ) {
          notebookEdits.push(
            code.NotebookEdit.updateCellMetadata(from, {
              ...cell.metadata,
              id: wanted.id,
              name: wanted.name,
              config: wanted.config,
            }),
          );
        }
      }
      if (start + end < current.length || start + end < target.length) {
        notebookEdits.push(
          code.NotebookEdit.replaceCells(
            new code.NotebookRange(start, current.length - end),
            target.slice(start, target.length - end).map(cellData),
          ),
        );
      }
      const metadata = notebookMetadata(document.metadata);
      if (
        JSON.stringify(metadata.app_config) !==
        JSON.stringify(contents.app_config)
      ) {
        notebookEdits.push(
          code.NotebookEdit.updateNotebookMetadata({
            ...document.metadata,
            app_config: contents.app_config,
            header: metadata.header,
          }),
        );
      }
      if (notebookEdits.length > 0) edit.set(document.uri, notebookEdits);
      return edit;
    };

    const documentOf = (notebookId: string) =>
      Effect.map(SubscriptionRef.get(notebooks), (map) =>
        Option.fromNullishOr(map.get(notebookId)),
      );

    const answer = Effect.fn("Mirror.answer")(function* (
      request: Bridge.DocumentRequest,
    ) {
      const document = yield* documentOf(request.notebookId);
      if (Option.isNone(document)) {
        return yield* Deferred.succeed(request.reply, false);
      }
      if (request._tag === "ApplyEdit") {
        applying.add(document.value);
        const applied = yield* code.workspace
          .applyEdit(editFor(document.value, request.contents))
          .pipe(
            Effect.ensuring(Effect.sync(() => applying.delete(document.value))),
          );
        if (applied) {
          yield* bridge.replace(
            request.notebookId,
            contentsOf(document.value),
            request.requestId,
          );
        }
        return yield* Deferred.succeed(request.reply, applied);
      }
      return yield* Deferred.succeed(
        request.reply,
        yield* code.workspace.save(document.value.uri),
      );
    });

    const lifecycle = yield* code.workspace.subscribeNotebookLifecycle;
    yield* lifecycle.pipe(
      Stream.runForEach((event) =>
        event.type === "opened"
          ? opened(event.document)
          : closed(event.document),
      ),
      Effect.forkScoped,
    );
    yield* code.workspace.notebookDocumentChanges.pipe(
      Stream.filter(mirrored),
      Stream.runForEach((event) => changed(event.notebook)),
      Effect.forkScoped,
    );
    yield* code.workspace.notebookDocumentSaved.pipe(
      Stream.runForEach((document) =>
        Option.match(idOf(document), {
          onNone: () => Effect.void,
          onSome: (id) => bridge.markSaved(id),
        }),
      ),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(bridge.documentRequests).pipe(
      Stream.runForEach((request) =>
        answer(request).pipe(
          Effect.catchCause((cause) =>
            Effect.andThen(
              Effect.logError("Could not carry out the host's request", cause),
              Deferred.succeed(request.reply, false),
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    const sync = Effect.fn("Mirror.sync")(function* (
      document: vscode.NotebookDocument,
    ) {
      const id = ids.get(document);
      if (id !== undefined) yield* bridge.replace(id, contentsOf(document));
    });

    return Service.of({ notebooks, idOf, cellIds, sync });
  }),
);
