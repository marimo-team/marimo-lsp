/**
 * Reads workspace state and tracks VS Code document changes.
 *
 * @module
 */
import {
  Context,
  Data,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Queue,
  Scope,
  Stream,
} from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as VsCodeInterop from "./VsCodeInterop.ts";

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
  // The stream can finish before the registration scope closes.
  const scope = yield* Scope.fork(yield* Effect.scope);
  const stop = Scope.close(scope, Exit.void);
  return yield* Effect.gen(function* () {
    const queue = yield* Effect.acquireRelease(
      Queue.unbounded<NotebookLifecycleEvent>(),
      Queue.shutdown,
    );
    yield* VsCodeInterop.acquireDisposable(() =>
      source.onDidOpenNotebookDocument((document) =>
        Queue.offerUnsafe(queue, { type: "opened", document }),
      ),
    );
    yield* VsCodeInterop.acquireDisposable(() =>
      source.onDidCloseNotebookDocument((document) =>
        Queue.offerUnsafe(queue, { type: "closed", document }),
      ),
    );
    for (const document of source.notebookDocuments) {
      Queue.offerUnsafe(queue, { type: "opened", document });
    }
    return Stream.fromQueue(queue).pipe(Stream.ensuring(stop));
  }).pipe(
    Scope.provide(scope),
    Effect.onError(() => stop),
  );
});

/** Reads and writes notebook contents for a registered notebook type. */
export interface NotebookSerializer {
  readonly deserialize: (
    content: Uint8Array,
  ) => Effect.Effect<vscode.NotebookData, Error>;
  readonly serialize: (
    data: vscode.NotebookData,
  ) => Effect.Effect<Uint8Array, Error>;
}

/** Cancels each request with VS Code and all outstanding requests on disposal. */
export const makeNotebookSerializer = Effect.fnUntraced(function* (
  impl: NotebookSerializer,
) {
  const run = yield* FiberSet.makeRuntimePromise();
  const invoke = async <A>(
    token: vscode.CancellationToken,
    task: () => Effect.Effect<A, Error>,
  ) => {
    if (token.isCancellationRequested) return run(Effect.interrupt);
    const controller = new AbortController();
    const listener = token.onCancellationRequested(() => controller.abort());
    try {
      return await run(Effect.suspend(task), { signal: controller.signal });
    } finally {
      listener.dispose();
    }
  };
  const serializer: vscode.NotebookSerializer = {
    deserializeNotebook: (content, token) =>
      invoke(token, () => impl.deserialize(content)),
    serializeNotebook: (data, token) =>
      invoke(token, () => impl.serialize(data)),
  };
  return serializer;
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
    impl: NotebookSerializer,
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
      impl: NotebookSerializer,
      options?: vscode.NotebookDocumentContentOptions,
    ) {
      const serializer = yield* makeNotebookSerializer(impl);
      yield* VsCodeInterop.acquireDisposable(() =>
        api.registerNotebookSerializer(notebookType, serializer, options),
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
      subscribeNotebookChanges: VsCodeInterop.subscribeEvent(
        api.onDidChangeNotebookDocument,
      ),
      subscribeNotebookLifecycle: makeNotebookLifecycle(api),
      applyEdit,
    });
  }),
);
