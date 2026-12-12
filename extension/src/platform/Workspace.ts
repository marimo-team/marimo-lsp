/**
 * Reads workspace state and tracks VS Code document changes.
 *
 * @module
 */
import { Context, Data, Effect, Layer, Queue, Scope, Stream } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import { acquireDisposable } from "../lib/acquireDisposable.ts";
import { subscribeEvent } from "../lib/subscribeEvent.ts";

export class FileSystemError extends Data.TaggedError(
  "Workspace.FileSystemError",
)<{
  readonly cause: unknown;
}> {}

/** Captures an exception raised by VS Code while applying a workspace edit. */
export class EditError extends Data.TaggedError("Workspace.EditError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export interface NotebookLifecycleEvent {
  readonly type: "opened" | "closed";
  readonly document: vscode.NotebookDocument;
}

type NotebookLifecycleSource = Pick<
  typeof vscode.workspace,
  | "notebookDocuments"
  | "onDidOpenNotebookDocument"
  | "onDidCloseNotebookDocument"
>;

/**
 * Reports documents that are already open and subsequent open and close events.
 *
 * The listeners are installed before the snapshot is taken. A document opened
 * during setup can appear twice, so handle repeated opens for the same document.
 */
export const makeNotebookLifecycle = Effect.fn(
  "Workspace.makeNotebookLifecycle",
)(function* (source: NotebookLifecycleSource) {
  const queue = yield* Queue.make<NotebookLifecycleEvent>();
  const [opened, closed] = yield* Effect.sync(() => {
    const opened = source.onDidOpenNotebookDocument((document) =>
      Queue.offerUnsafe(queue, { type: "opened", document }),
    );
    try {
      return [
        opened,
        source.onDidCloseNotebookDocument((document) =>
          Queue.offerUnsafe(queue, { type: "closed", document }),
        ),
      ] as const;
    } catch (error) {
      opened.dispose();
      throw error;
    }
  });

  let stopped = false;
  const stop = Effect.suspend(() => {
    if (stopped) {
      return Effect.void;
    }

    stopped = true;
    return Effect.sync(() => {
      opened.dispose();
      closed.dispose();
    }).pipe(Effect.andThen(Queue.shutdown(queue)));
  });
  yield* Effect.addFinalizer(() => stop);

  Queue.offerAllUnsafe(
    queue,
    source.notebookDocuments.map((document) => ({
      type: "opened" as const,
      document,
    })),
  );
  return Stream.fromQueue(queue).pipe(Stream.ensuring(stop));
});

export interface FileSystem {
  readonly writeFile: (
    uri: vscode.Uri,
    contents: Uint8Array,
  ) => Effect.Effect<void, FileSystemError>;
}

export interface Interface {
  readonly fs: FileSystem;
  readonly getNotebookDocuments: Effect.Effect<
    readonly vscode.NotebookDocument[]
  >;
  readonly getTextDocuments: Effect.Effect<readonly vscode.TextDocument[]>;
  readonly getConfiguration: (
    section: string,
    scope?: vscode.ConfigurationScope,
  ) => Effect.Effect<vscode.WorkspaceConfiguration>;
  readonly registerNotebookSerializer: (
    notebookType: string,
    impl: vscode.NotebookSerializer,
    options?: vscode.NotebookDocumentContentOptions,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * Subscribes to notebook changes and buffers events until the stream is read.
   *
   * The listener is active when this effect returns. Closing the caller's
   * scope removes the listener and shuts down its queue.
   */
  readonly subscribeNotebookChanges: Effect.Effect<
    Stream.Stream<vscode.NotebookDocumentChangeEvent>,
    never,
    Scope.Scope
  >;
  readonly subscribeNotebookLifecycle: Effect.Effect<
    Stream.Stream<NotebookLifecycleEvent>,
    never,
    Scope.Scope
  >;
  /** Returns `false` if VS Code declines the edit. An exception fails the effect with `EditError`. */
  readonly applyEdit: (
    edit: vscode.WorkspaceEdit,
  ) => Effect.Effect<boolean, EditError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Workspace",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const api = vscode.workspace;

    const writeFile = Effect.fn("Workspace.fs.writeFile")(function* (
      uri: vscode.Uri,
      contents: Uint8Array,
    ) {
      yield* Effect.tryPromise({
        try: () => api.fs.writeFile(uri, contents),
        catch: (cause) => new FileSystemError({ cause }),
      });
    });

    const getConfiguration = Effect.fn("Workspace.getConfiguration")(function* (
      section: string,
      scope?: vscode.ConfigurationScope,
    ) {
      return yield* Effect.sync(() => api.getConfiguration(section, scope));
    });

    const registerNotebookSerializer = Effect.fn(
      "Workspace.registerNotebookSerializer",
    )(function* (
      notebookType: string,
      impl: vscode.NotebookSerializer,
      options?: vscode.NotebookDocumentContentOptions,
    ) {
      yield* acquireDisposable(() =>
        api.registerNotebookSerializer(notebookType, impl, options),
      );
    });

    const applyEdit = Effect.fn("Workspace.applyEdit")(function* (
      edit: vscode.WorkspaceEdit,
    ) {
      return yield* Effect.tryPromise({
        try: () => api.applyEdit(edit),
        catch: (cause) =>
          new EditError({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      });
    });

    return Service.of({
      fs: {
        writeFile,
      },
      getNotebookDocuments: Effect.sync(() => api.notebookDocuments),
      getTextDocuments: Effect.sync(() => api.textDocuments),
      getConfiguration,
      registerNotebookSerializer,
      subscribeNotebookChanges: subscribeEvent(api.onDidChangeNotebookDocument),
      subscribeNotebookLifecycle: makeNotebookLifecycle(api),
      applyEdit,
    });
  }),
);
