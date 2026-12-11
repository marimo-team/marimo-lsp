/**
 * Shares one notebook session among the editors for each open marimo document.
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

/** Lists, observes, and runs marimo notebooks in this VS Code window. */
export interface Interface {
  /** Connects an editor to the widget state shared by all editors of its notebook. */
  readonly widgets: (
    editor: vscode.NotebookEditor,
  ) => Effect.Effect<Notebook.Widgets>;
  /** Lists the marimo documents open in this window, including untitled notebooks. */
  readonly list: Effect.Effect<readonly vscode.NotebookDocument[]>;
  /**
   * Submits cells from one local notebook using their current editor contents.
   *
   * Returns a run receipt once the kernel accepts the request. An empty cell
   * list returns `undefined`. Save an untitled notebook to a local file first.
   */
  readonly run: (
    cells: readonly vscode.NotebookCell[],
    target: Notebook.RunTarget,
  ) => Effect.Effect<Run | undefined, Kernel.Error>;
  /** Cancels the run identified by a receipt from this notebook's current runtime. */
  readonly cancel: (
    document: vscode.NotebookDocument,
    run: Run,
  ) => Effect.Effect<Run, Kernel.Error>;
  /** Interrupts work in the connected kernel, if any. Kernel errors are logged. */
  readonly interrupt: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  /** Restarts a connected kernel and waits until it is ready. Does nothing before the first run. */
  readonly restart: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void, Kernel.Error>;
  /** Stops the connected runtime, if any. Kernel errors are logged. */
  readonly stop: (document: vscode.NotebookDocument) => Effect.Effect<void>;
  /**
   * Streams the current model and subsequent changes until the document closes.
   *
   * Readers share a session for the same document. Observation works before
   * the first run and includes edits that have yet to be saved.
   */
  readonly observe: (
    document: vscode.NotebookDocument,
  ) => Stream.Stream<Notebook.Model>;
}

/** Yield this service to observe a document or submit cells for execution. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/OpenNotebooks",
) {}

/** Opens a session for each marimo document and releases it when VS Code closes the document. */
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
    const getSession = (document: vscode.NotebookDocument) =>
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
          const notebook = yield* getSession(event.notebook);
          yield* notebook.refreshFromEditor;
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
            : Effect.asVoid(getSession(document)),
      ),
      Effect.forkScoped,
    );

    for (const document of yield* list)
      if (!document.isClosed) yield* getSession(document);

    const run = Effect.fn("OpenNotebooks.run")(function* (
      cells: readonly vscode.NotebookCell[],
      target: Notebook.RunTarget,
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
      const notebook = yield* getSession(document);
      return yield* notebook.run(cells, target);
    });
    const interrupt = Effect.fn("OpenNotebooks.interrupt")(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebook = yield* getSession(document);
      yield* notebook.interrupt.pipe(Effect.ignore({ log: true }));
    });
    const restart = Effect.fn("OpenNotebooks.restart")(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebook = yield* getSession(document);
      yield* notebook.restart;
    });
    const stop = Effect.fn("OpenNotebooks.stop")(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebook = yield* getSession(document);
      yield* notebook.stop.pipe(Effect.ignore({ log: true }));
    });
    const cancel = Effect.fn("OpenNotebooks.cancel")(function* (
      document: vscode.NotebookDocument,
      run: Run,
    ) {
      const notebook = yield* getSession(document);
      return yield* notebook.cancel(run);
    });
    const observe = (document: vscode.NotebookDocument) =>
      Stream.unwrap(
        getSession(document).pipe(Effect.map((notebook) => notebook.changes)),
      );
    const widgets = Effect.fn("OpenNotebooks.widgets")(function* (
      editor: vscode.NotebookEditor,
    ) {
      const notebook = yield* getSession(editor.notebook);
      return notebook.widgets(editor);
    });
    return Service.of({
      list,
      run,
      interrupt,
      restart,
      stop,
      cancel,
      observe,
      widgets,
    });
  }),
);
