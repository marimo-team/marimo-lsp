/**
 * Shares a document attachment across all VS Code editors showing the same notebook.
 *
 * @module
 */
import { Kernel } from "@marimo-team/host";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import type { DuplicateCellId } from "@marimo-team/tools";
import {
  Context,
  Deferred,
  Effect,
  Equal,
  Exit,
  Layer,
  type Scope,
  ScopedCache,
  Stream,
  SubscriptionRef,
} from "effect";
import type { RpcClientError } from "effect/rpc";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as Analysis from "./Analysis.ts";
import * as Notebook from "./Notebook.ts";

/** Lists, observes, and runs marimo notebooks in this VS Code window. */
export interface Interface {
  /** Connects an editor to the widget state shared by all editors of its notebook. */
  readonly widgets: (
    editor: vscode.NotebookEditor,
  ) => Effect.Effect<Notebook.Widgets, Kernel.Error>;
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
   * Readers see unsaved edits before the first run. If both the notebook
   * and its source have edits on first access, readers wait for the next
   * successful attachment or the document to close.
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

/** Releases each attachment when its document closes. Host sessions survive until deactivation. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const list = Effect.map(code.workspace.getNotebookDocuments, (documents) =>
      documents.filter((document) => document.notebookType === NOTEBOOK_TYPE),
    );
    const lookup = Effect.fnUntraced(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebook = yield* Notebook.attach(document);
      const analysis = yield* Analysis.share(document, notebook.changes);
      return { ...notebook, analysis };
    });
    const attachments = yield* ScopedCache.makeWith({
      lookup,
      capacity: Infinity,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Infinity : 0),
    });
    // A conflict on first access can clear while the controller is still
    // selected. Resume its readers on the next successful attachment.
    type Attachment = Effect.Success<ReturnType<typeof lookup>>;
    const waiting = new WeakMap<
      vscode.NotebookDocument,
      Deferred.Deferred<Attachment | undefined>
    >();
    const resolveWaiters = (
      document: vscode.NotebookDocument,
      attachment?: Attachment,
    ) => {
      const pending = waiting.get(document);
      if (!pending) return Effect.void;
      waiting.delete(document);
      return Deferred.succeed(pending, attachment);
    };
    // VS Code may reopen the same URI with a different document object.
    const getAttachment = (document: vscode.NotebookDocument) =>
      document.isClosed
        ? Effect.interrupt
        : ScopedCache.get(attachments, Equal.byReferenceUnsafe(document)).pipe(
            Effect.tap((attachment) => resolveWaiters(document, attachment)),
          );
    const awaitAttachment = Effect.fnUntraced(function* (
      document: vscode.NotebookDocument,
    ) {
      if (document.isClosed) return undefined;
      const pending =
        waiting.get(document) ?? Deferred.makeUnsafe<Attachment | undefined>();
      waiting.set(document, pending);
      return yield* getAttachment(document).pipe(
        Effect.catch(() => Deferred.await(pending)),
      );
    });
    const documents = yield* SubscriptionRef.make<
      readonly vscode.NotebookDocument[]
    >([]);
    const refresh = Effect.flatMap(list, (current) =>
      SubscriptionRef.set(documents, current),
    );
    yield* code.workspace.watchNotebooks(NOTEBOOK_TYPE, {
      opened: (document) =>
        getAttachment(document).pipe(
          Effect.catch((error) => code.window.showErrorMessage(error.message)),
          Effect.andThen(refresh),
        ),
      changed: (document) =>
        Effect.flatMap(
          getAttachment(document),
          (attachment) => attachment.refreshFromEditor,
        ).pipe(Effect.ignore({ log: true })),
      closed: (document) =>
        ScopedCache.invalidate(
          attachments,
          Equal.byReferenceUnsafe(document),
        ).pipe(
          Effect.andThen(() => resolveWaiters(document)),
          Effect.andThen(refresh),
        ),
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

      const notebook = yield* getAttachment(document);
      return yield* notebook.withRuntime(target, use);
    });

    const interrupt = Effect.fn("OpenNotebooks.interrupt")(
      function* (document: vscode.NotebookDocument) {
        const notebook = yield* getAttachment(document);
        yield* notebook.interrupt;
      },
      Effect.ignore({ log: true }),
    );

    const restart = Effect.fn("OpenNotebooks.restart")(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebook = yield* getAttachment(document);
      yield* notebook.restart;
    });

    const stop = Effect.fn("OpenNotebooks.stop")(
      function* (document: vscode.NotebookDocument) {
        const notebook = yield* getAttachment(document);
        yield* notebook.stop;
      },
      Effect.ignore({ log: true }),
    );

    const cancel = Effect.fn("OpenNotebooks.cancel")(function* (
      document: vscode.NotebookDocument,
      run: typeof Schemas.Run.Type,
    ) {
      const notebook = yield* getAttachment(document);
      return yield* notebook.cancel(run);
    });

    const observe = (document: vscode.NotebookDocument) =>
      Stream.unwrap(
        Effect.map(
          awaitAttachment(document),
          (notebook) => notebook?.changes ?? Stream.empty,
        ),
      );

    const widgets = Effect.fn("OpenNotebooks.widgets")(function* (
      editor: vscode.NotebookEditor,
    ) {
      const notebook = yield* getAttachment(editor.notebook);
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
          Effect.map(
            awaitAttachment(document),
            (attachment) => attachment?.analysis ?? Stream.empty,
          ),
        ),
      widgets,
    });
  }),
);
