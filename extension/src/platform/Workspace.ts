/**
 * Reads workspace state and tracks VS Code document changes.
 *
 * @module
 */
import { Context, Data, Effect, Layer, Queue, Scope, Stream } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as Request from "./VsCode/Request.ts";
import * as Scoped from "./VsCode/Scoped.ts";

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

interface NotebookHandlers {
  readonly opened: (document: vscode.NotebookDocument) => Effect.Effect<void>;
  readonly changed: (document: vscode.NotebookDocument) => Effect.Effect<void>;
  readonly closed: (document: vscode.NotebookDocument) => Effect.Effect<void>;
}

type NotebookSource = Pick<
  typeof vscode.workspace,
  | "notebookDocuments"
  | "onDidOpenNotebookDocument"
  | "onDidChangeNotebookDocument"
  | "onDidCloseNotebookDocument"
>;

/** Installs listeners before opening the initial documents, then drains events in VS Code order. */
export const makeWatchNotebooks = (source: NotebookSource) =>
  Effect.fn("Workspace.watchNotebooks")(function* (
    notebookType: string,
    handlers: NotebookHandlers,
  ) {
    const events = yield* Effect.acquireRelease(
      Queue.unbounded<{
        type: keyof NotebookHandlers;
        document: vscode.NotebookDocument;
      }>(),
      Queue.shutdown,
    );
    const enqueue = (
      type: keyof NotebookHandlers,
      document: vscode.NotebookDocument,
    ) => {
      if (document.notebookType === notebookType) {
        Queue.offerUnsafe(events, { type, document });
      }
    };
    yield* Scoped.acquireDisposable(() =>
      source.onDidOpenNotebookDocument((doc) => enqueue("opened", doc)),
    );
    yield* Scoped.acquireDisposable(() =>
      source.onDidCloseNotebookDocument((doc) => enqueue("closed", doc)),
    );
    yield* Scoped.acquireDisposable(() =>
      source.onDidChangeNotebookDocument((event) => {
        // Rendering outputs and execution summaries must not trigger a refresh.
        if (
          event.contentChanges.length ||
          event.metadata !== undefined ||
          event.cellChanges.some(
            (change) =>
              change.document !== undefined || change.metadata !== undefined,
          )
        ) {
          enqueue("changed", event.notebook);
        }
      }),
    );

    // A document can appear in both the snapshot and the open queue.
    const opened = new WeakSet<vscode.NotebookDocument>();
    const open = (document: vscode.NotebookDocument) => {
      if (document.isClosed || opened.has(document)) {
        return Effect.void;
      }
      opened.add(document);
      return handlers.opened(document);
    };
    for (const document of source.notebookDocuments) {
      if (document.notebookType === notebookType) {
        yield* open(document);
      }
    }
    yield* Stream.fromQueue(events).pipe(
      Stream.runForEach(({ type, document }) => {
        if (type === "opened") {
          return open(document);
        }
        if (type === "closed") {
          return handlers.closed(document);
        }
        return document.isClosed ? Effect.void : handlers.changed(document);
      }),
      Effect.forkScoped,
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

/** Adapts an Effect notebook serializer to VS Code's cancellable callbacks. */
export const makeNotebookSerializer = Effect.fnUntraced(function* (
  serializer: NotebookSerializer,
) {
  const runRequest = yield* Request.makeRunner;

  const adapter: vscode.NotebookSerializer = {
    deserializeNotebook: (content, token) =>
      runRequest(token, () => serializer.deserialize(content)),
    serializeNotebook: (data, token) =>
      runRequest(token, () => serializer.serialize(data)),
  };

  return adapter;
});

/** Describes a code cell before VS Code assigns its document and index. */
export interface CodeCell {
  readonly value: string;
  readonly languageId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

function createCell({ value, languageId, metadata }: CodeCell) {
  const data = new vscode.NotebookCellData(
    vscode.NotebookCellKind.Code,
    value,
    languageId,
  );
  data.metadata = metadata;
  return data;
}

interface Insertion {
  readonly index: number;
  readonly cells: readonly CodeCell[];
}

/** Reads and writes bytes through the provider registered for each URI scheme. */
export interface FileSystem {
  /** Reads the saved file. Use the open document to include unsaved edits. */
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
  /** Returns the open workspace folders in VS Code order, or an empty list for a loose file. */
  readonly getWorkspaceFolders: Effect.Effect<
    readonly vscode.WorkspaceFolder[]
  >;
  readonly getNotebookDocuments: Effect.Effect<
    readonly vscode.NotebookDocument[]
  >;
  readonly getTextDocuments: Effect.Effect<readonly vscode.TextDocument[]>;
  readonly getConfiguration: (
    section: string,
    scope?: vscode.ConfigurationScope,
  ) => Effect.Effect<vscode.WorkspaceConfiguration>;
  /** Buffers settings changes from the moment the subscription is acquired. */
  readonly subscribeConfigurationChanges: Effect.Effect<
    Stream.Stream<vscode.ConfigurationChangeEvent>,
    never,
    Scope.Scope
  >;
  /** Tracks folders added to or removed from the current workspace. */
  readonly subscribeWorkspaceFolderChanges: Effect.Effect<
    Stream.Stream<vscode.WorkspaceFoldersChangeEvent>,
    never,
    Scope.Scope
  >;
  /** Watches matching files in all workspace folders until the scope closes. */
  readonly createFileSystemWatcher: (
    pattern: string,
  ) => Effect.Effect<vscode.FileSystemWatcher, never, Scope.Scope>;
  readonly registerNotebookSerializer: (
    notebookType: string,
    impl: NotebookSerializer,
    options?: vscode.NotebookDocumentContentOptions,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Opens existing notebooks before returning and watches content changes until disposal. */
  readonly watchNotebooks: (
    notebookType: string,
    handlers: NotebookHandlers,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly subscribeNotebookCloses: Effect.Effect<
    Stream.Stream<vscode.NotebookDocument>,
    never,
    Scope.Scope
  >;
  /** Returns `false` if VS Code declines the edit. An exception fails the effect with `EditError`. */
  readonly insertNotebookCells: (
    document: vscode.NotebookDocument,
    insertions: readonly Insertion[],
  ) => Effect.Effect<boolean, EditError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Workspace",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const api = vscode.workspace;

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
      impl: NotebookSerializer,
      options?: vscode.NotebookDocumentContentOptions,
    ) {
      const serializer = yield* makeNotebookSerializer(impl);
      yield* Scoped.acquireDisposable(() =>
        api.registerNotebookSerializer(notebookType, serializer, options),
      );
    });

    const insertNotebookCells = Effect.fn("Workspace.insertNotebookCells")(
      function* (
        document: vscode.NotebookDocument,
        insertions: readonly Insertion[],
      ) {
        return yield* Effect.tryPromise({
          try: () => {
            const edit = new vscode.WorkspaceEdit();
            edit.set(
              document.uri,
              insertions.map(({ index, cells }) =>
                vscode.NotebookEdit.insertCells(index, cells.map(createCell)),
              ),
            );
            return api.applyEdit(edit);
          },
          catch: (cause) =>
            new EditError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });
      },
    );

    return Service.of({
      fs: {
        readFile,
        writeFile,
      },
      getWorkspaceFolders: Effect.sync(() => api.workspaceFolders ?? []),
      getNotebookDocuments: Effect.sync(() => api.notebookDocuments),
      getTextDocuments: Effect.sync(() => api.textDocuments),
      getConfiguration,
      subscribeConfigurationChanges: Scoped.subscribeEvent(
        api.onDidChangeConfiguration,
      ),
      subscribeWorkspaceFolderChanges: Scoped.subscribeEvent(
        api.onDidChangeWorkspaceFolders,
      ),
      createFileSystemWatcher: (pattern) =>
        Effect.acquireRelease(
          Effect.sync(() => api.createFileSystemWatcher(pattern)),
          (watcher) => Effect.sync(() => watcher.dispose()),
        ),
      registerNotebookSerializer,
      watchNotebooks: makeWatchNotebooks(api),
      subscribeNotebookCloses: Scoped.subscribeEvent(
        api.onDidCloseNotebookDocument,
      ),
      insertNotebookCells,
    });
  }),
);
