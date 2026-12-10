/**
 * Tracks this window's open marimo notebooks and releases each session when its document closes.
 *
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Equal, Layer, ScopedCache, Stream } from "effect";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../../constants.ts";
import * as Kernel from "../../host/notebook/Kernel.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as Notebook from "./Notebook.ts";

type Run = typeof Schemas.Run.Type;

export interface Interface {
  readonly list: Effect.Effect<readonly vscode.NotebookDocument[]>;
  readonly run: (
    cells: readonly vscode.NotebookCell[],
    target: Notebook.Target,
  ) => Effect.Effect<Run | undefined, Kernel.Error>;
  readonly cancel: (
    document: vscode.NotebookDocument,
    run: Run,
  ) => Effect.Effect<Run, Kernel.Error>;
  readonly interrupt: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly restart: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void, Kernel.Error>;
  readonly stop: (document: vscode.NotebookDocument) => Effect.Effect<void>;
  readonly observe: (
    document: vscode.NotebookDocument,
    target?: Notebook.Target,
  ) => Stream.Stream<Notebook.Model>;
}
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/OpenNotebooks",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const list = Effect.map(code.workspace.getNotebookDocuments, (documents) =>
      documents.filter((document) => document.notebookType === NOTEBOOK_TYPE),
    );
    const sessions = yield* ScopedCache.make({
      lookup: Notebook.make,
      capacity: Infinity,
    });
    // VS Code may reopen the same URI with a different document object.
    const session = (document: vscode.NotebookDocument) =>
      document.isClosed
        ? Effect.interrupt
        : ScopedCache.get(sessions, Equal.byReferenceUnsafe(document));
    const edits = yield* code.workspace.subscribeNotebookChanges;
    yield* edits.pipe(
      Stream.filter(
        (event) =>
          event.notebook.notebookType === NOTEBOOK_TYPE &&
          !event.notebook.isClosed &&
          (event.contentChanges.length > 0 ||
            event.metadata !== undefined ||
            event.cellChanges.some(
              (change) =>
                change.document !== undefined || change.metadata !== undefined,
            )),
      ),
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          const entry = yield* session(event.notebook);
          yield* entry.readDocument;
        }),
      ),
      Effect.forkScoped,
    );
    const lifecycle = yield* code.workspace.subscribeNotebookLifecycle;
    yield* lifecycle.pipe(
      Stream.filter(({ document }) => document.notebookType === NOTEBOOK_TYPE),
      Stream.runForEach(({ type, document }) =>
        type === "closed"
          ? ScopedCache.invalidate(sessions, Equal.byReferenceUnsafe(document))
          : document.isClosed
            ? Effect.void
            : Effect.asVoid(session(document)),
      ),
      Effect.forkScoped,
    );

    for (const document of yield* list)
      if (!document.isClosed) yield* session(document);

    const run = Effect.fn("OpenNotebooks.run")(function* (
      cells: readonly vscode.NotebookCell[],
      target: Notebook.Target,
    ) {
      if (!cells.length) return undefined;
      const document = cells[0].notebook;
      if (document.uri.scheme !== "file" || document.isUntitled)
        return yield* Effect.fail(
          new Kernel.Error({
            message:
              "Save the notebook to a local Python file before running cells.",
          }),
        );
      const entry = yield* session(document);
      return yield* entry.run(cells, target);
    });
    const interrupt = Effect.fn("OpenNotebooks.interrupt")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.interrupt.pipe(Effect.ignore({ log: true }));
    });
    const restart = Effect.fn("OpenNotebooks.restart")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.restart;
    });
    const stop = Effect.fn("OpenNotebooks.stop")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.stop.pipe(Effect.ignore({ log: true }));
    });
    const cancel = Effect.fn("OpenNotebooks.cancel")(function* (
      document: vscode.NotebookDocument,
      run: Run,
    ) {
      const entry = yield* session(document);
      return yield* entry.cancel(run);
    });
    const observe = (
      document: vscode.NotebookDocument,
      target?: Notebook.Target,
    ) =>
      Stream.unwrap(
        session(document).pipe(Effect.map((entry) => entry.observe(target))),
      );
    return Service.of({ list, run, interrupt, restart, stop, cancel, observe });
  }),
);
