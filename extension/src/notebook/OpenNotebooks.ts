/**
 * Shares one notebook session among the editors for each open marimo document.
 *
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import type { DuplicateCellId } from "@marimo-team/tools";
import {
  Context,
  Effect,
  Equal,
  Layer,
  type Scope,
  ScopedCache,
  Stream,
  SubscriptionRef,
} from "effect";
import type { RpcClientError } from "effect/rpc";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../constants.ts";
import * as Kernel from "../host/notebook/Kernel.ts";
import * as VsCode from "../platform/VsCode.ts";
import * as Analysis from "./Analysis.ts";
import * as Notebook from "./Notebook.ts";

/** Lists, observes, and runs marimo notebooks in this VS Code window. */
export interface Interface {
  /** Connects an editor to the widget state shared by all editors of its notebook. */
  readonly widgets: (
    editor: vscode.NotebookEditor,
  ) => Effect.Effect<Notebook.Widgets>;
  /** Lists the marimo documents open in this window, including untitled notebooks. */
  readonly list: Effect.Effect<readonly vscode.NotebookDocument[]>;
  /** Emits the open documents initially and when a notebook opens or closes. */
  readonly changes: Stream.Stream<readonly vscode.NotebookDocument[]>;
  /**
   * Runs an effect in one Python runtime, starting it if needed.
   *
   * Interrupting or replacing the runtime, or closing the document, interrupts
   * the callback. Its scope closes when it finishes. Submitted runs continue
   * in the notebook, so callers can return a run and read its output later.
   */
  readonly withRuntime: <A, E, R>(
    document: vscode.NotebookDocument,
    target: Notebook.RunTarget,
    use: (notebook: Notebook.Runtime) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | Kernel.Error, Exclude<R, Scope.Scope>>;
  /** Cancels the run identified by a receipt from this notebook's current runtime. */
  readonly cancel: (
    document: vscode.NotebookDocument,
    run: typeof Schemas.Run.Type,
  ) => Effect.Effect<typeof Schemas.Run.Type, Kernel.Error>;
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
  /** Observes the current editor's Python dependencies and diagnostics without a kernel. */
  readonly observeAnalysis: (
    document: vscode.NotebookDocument,
  ) => Stream.Stream<
    Analysis.Snapshot,
    RpcClientError.RpcClientError | DuplicateCellId
  >;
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
      lookup: Effect.fnUntraced(function* (document: vscode.NotebookDocument) {
        const notebook = yield* Notebook.make(document);
        const analysis = yield* Analysis.share(
          document,
          notebook.changes.pipe(Stream.map((model) => model.cells)),
        );
        return { ...notebook, analysis };
      }),
      capacity: Infinity,
    });
    // VS Code may reopen the same URI with a different document object.
    const getSession = (document: vscode.NotebookDocument) =>
      document.isClosed
        ? Effect.interrupt
        : ScopedCache.get(sessions, Equal.byReferenceUnsafe(document));
    const documents = yield* SubscriptionRef.make<
      readonly vscode.NotebookDocument[]
    >([]);
    const refresh = Effect.flatMap(list, (current) =>
      SubscriptionRef.set(documents, current),
    );
    yield* code.workspace.watchNotebooks(NOTEBOOK_TYPE, {
      opened: (document) => Effect.andThen(getSession(document), refresh),
      changed: (document) =>
        Effect.flatMap(
          getSession(document),
          (session) => session.refreshFromEditor,
        ),
      closed: (document) =>
        ScopedCache.invalidate(
          sessions,
          Equal.byReferenceUnsafe(document),
        ).pipe(Effect.andThen(refresh)),
    });

    const withRuntime = Effect.fn("OpenNotebooks.withRuntime")(function* <
      A,
      E,
      R,
    >(
      document: vscode.NotebookDocument,
      target: Notebook.RunTarget,
      use: (notebook: Notebook.Runtime) => Effect.Effect<A, E, R>,
    ) {
      if (document.uri.scheme !== "file" || document.isUntitled) {
        return yield* new Kernel.Error({
          message:
            "Save the notebook to a local Python file before running cells.",
        });
      }

      const notebook = yield* getSession(document);
      return yield* notebook.withRuntime(target, use);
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
      run: typeof Schemas.Run.Type,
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
      changes: SubscriptionRef.changes(documents),
      withRuntime,
      interrupt,
      restart,
      stop,
      cancel,
      observe,
      observeAnalysis: (document) =>
        Stream.unwrap(
          getSession(document).pipe(Effect.map((session) => session.analysis)),
        ),
      widgets,
    });
  }),
);
