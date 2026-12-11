/**
 * Reads workspace state and tracks VS Code document changes.
 *
 * @module
 */
import {
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Queue,
  Scope,
  Stream,
} from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import { acquireDisposable } from "../lib/acquireDisposable.ts";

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
    if (stopped) return Effect.void;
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
  readonly createDirectory: (
    uri: vscode.Uri,
  ) => Effect.Effect<void, FileSystemError>;
  readonly readFile: (
    uri: vscode.Uri,
  ) => Effect.Effect<Uint8Array, FileSystemError>;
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
  readonly getWorkspaceFolders: Effect.Effect<
    Option.Option<readonly vscode.WorkspaceFolder[]>
  >;
  readonly isTrusted: () => boolean;
  readonly registerNotebookSerializer: (
    notebookType: string,
    impl: vscode.NotebookSerializer,
    options?: vscode.NotebookDocumentContentOptions,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /**
   * Subscribes to notebook changes and buffers events until the stream is read.
   *
   * The listener is active when this effect returns. Closing the caller's
   * scope removes it.
   */
  readonly subscribeNotebookChanges: Effect.Effect<
    Stream.Stream<vscode.NotebookDocumentChangeEvent>,
    never,
    Scope.Scope
  >;
  readonly notebookDocumentOpened: Stream.Stream<vscode.NotebookDocument>;
  readonly subscribeNotebookLifecycle: Effect.Effect<
    Stream.Stream<NotebookLifecycleEvent>,
    never,
    Scope.Scope
  >;
  readonly textDocumentChanges: Stream.Stream<vscode.TextDocumentChangeEvent>;
  readonly notebookDocumentClosed: Stream.Stream<vscode.NotebookDocument>;
  readonly fileRenames: Stream.Stream<vscode.FileRenameEvent>;
  readonly fileDeletes: Stream.Stream<vscode.FileDeleteEvent>;
  readonly configurationChanges: Stream.Stream<vscode.ConfigurationChangeEvent>;
  /** Returns `false` if VS Code declines the edit. An exception fails the effect with `EditError`. */
  readonly applyEdit: (
    edit: vscode.WorkspaceEdit,
  ) => Effect.Effect<boolean, EditError>;
  readonly openNotebookDocument: (
    uri: vscode.Uri,
  ) => Effect.Effect<vscode.NotebookDocument>;
  readonly openUntitledNotebookDocument: (
    notebookType: string,
    content?: vscode.NotebookData,
  ) => Effect.Effect<vscode.NotebookDocument>;
  readonly openUntitledTextDocument: (options: {
    readonly content?: string;
    readonly language?: string;
  }) => Effect.Effect<vscode.TextDocument>;
  readonly createFileSystemWatcher: (
    globPattern: vscode.GlobPattern,
  ) => Stream.Stream<{ readonly uri: vscode.Uri; readonly type: 1 | 2 | 3 }>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Workspace",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const api = vscode.workspace;

    const createDirectory = Effect.fn("Workspace.fs.createDirectory")(
      function* (uri: vscode.Uri) {
        yield* Effect.tryPromise({
          try: () => api.fs.createDirectory(uri),
          catch: (cause) => new FileSystemError({ cause }),
        });
      },
    );

    const readFile = Effect.fn("Workspace.fs.readFile")(function* (
      uri: vscode.Uri,
    ) {
      return yield* Effect.tryPromise({
        try: () => api.fs.readFile(uri),
        catch: (cause) => new FileSystemError({ cause }),
      });
    });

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

    const openNotebookDocument = Effect.fn("Workspace.openNotebookDocument")(
      function* (uri: vscode.Uri) {
        return yield* Effect.promise(() => api.openNotebookDocument(uri));
      },
    );

    const openUntitledNotebookDocument = Effect.fn(
      "Workspace.openUntitledNotebookDocument",
    )(function* (notebookType: string, content?: vscode.NotebookData) {
      return yield* Effect.promise(() =>
        api.openNotebookDocument(notebookType, content),
      );
    });

    const openUntitledTextDocument = Effect.fn(
      "Workspace.openUntitledTextDocument",
    )(function* (options: {
      readonly content?: string;
      readonly language?: string;
    }) {
      return yield* Effect.promise(() => api.openTextDocument(options));
    });

    const createFileSystemWatcher = (globPattern: vscode.GlobPattern) =>
      Stream.callback<{ uri: vscode.Uri; type: 1 | 2 | 3 }>((queue) =>
        acquireDisposable(() => {
          const watcher = api.createFileSystemWatcher(globPattern);
          watcher.onDidCreate((uri) =>
            Queue.offerUnsafe(queue, { uri, type: 1 }),
          );
          watcher.onDidChange((uri) =>
            Queue.offerUnsafe(queue, { uri, type: 2 }),
          );
          watcher.onDidDelete((uri) =>
            Queue.offerUnsafe(queue, { uri, type: 3 }),
          );
          return watcher;
        }),
      );

    return Service.of({
      fs: {
        createDirectory,
        readFile,
        writeFile,
      },
      getNotebookDocuments: Effect.sync(() => api.notebookDocuments),
      getTextDocuments: Effect.sync(() => api.textDocuments),
      getConfiguration,
      getWorkspaceFolders: Effect.sync(() =>
        Option.fromNullishOr(api.workspaceFolders),
      ),
      isTrusted() {
        return api.isTrusted;
      },
      registerNotebookSerializer,
      subscribeNotebookChanges: Effect.gen(function* () {
        const queue =
          yield* Queue.unbounded<vscode.NotebookDocumentChangeEvent>();
        yield* acquireDisposable(() =>
          api.onDidChangeNotebookDocument((event) =>
            Queue.offerUnsafe(queue, event),
          ),
        );
        return Stream.fromQueue(queue);
      }),
      notebookDocumentOpened: Stream.callback<vscode.NotebookDocument>(
        (queue) =>
          acquireDisposable(() =>
            api.onDidOpenNotebookDocument((event) =>
              Queue.offerUnsafe(queue, event),
            ),
          ),
      ),
      subscribeNotebookLifecycle: makeNotebookLifecycle(api),
      textDocumentChanges: Stream.callback<vscode.TextDocumentChangeEvent>(
        (queue) =>
          acquireDisposable(() =>
            api.onDidChangeTextDocument((event) =>
              Queue.offerUnsafe(queue, event),
            ),
          ),
      ),
      notebookDocumentClosed: Stream.callback<vscode.NotebookDocument>(
        (queue) =>
          acquireDisposable(() =>
            api.onDidCloseNotebookDocument((event) =>
              Queue.offerUnsafe(queue, event),
            ),
          ),
      ),
      fileRenames: Stream.callback<vscode.FileRenameEvent>((queue) =>
        acquireDisposable(() =>
          api.onDidRenameFiles((event) => Queue.offerUnsafe(queue, event)),
        ),
      ),
      fileDeletes: Stream.callback<vscode.FileDeleteEvent>((queue) =>
        acquireDisposable(() =>
          api.onDidDeleteFiles((event) => Queue.offerUnsafe(queue, event)),
        ),
      ),
      configurationChanges: Stream.callback<vscode.ConfigurationChangeEvent>(
        (queue) =>
          acquireDisposable(() =>
            api.onDidChangeConfiguration((event) =>
              Queue.offerUnsafe(queue, event),
            ),
          ),
      ),
      applyEdit,
      openNotebookDocument,
      openUntitledNotebookDocument,
      openUntitledTextDocument,
      createFileSystemWatcher,
    });
  }),
);
