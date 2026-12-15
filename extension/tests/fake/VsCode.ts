import {
  Context,
  Effect,
  HashSet,
  Layer,
  Option,
  PubSub,
  Queue,
  Ref,
  Result,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as vscode from "vscode";

import { commandId } from "../../src/commands.ts";
import * as Commands from "../../src/platform/Commands.ts";
import * as Env from "../../src/platform/Env.ts";
import * as Notebooks from "../../src/platform/Notebooks.ts";
import * as CellOutput from "../../src/platform/Notebooks/CellOutput.ts";
import * as VsCode from "../../src/platform/VsCode.ts";
import * as Scoped from "../../src/platform/VsCode/Scoped.ts";
import * as Window from "../../src/platform/Window.ts";
import * as Workspace from "../../src/platform/Workspace.ts";
import { EventEmitter } from "./VsCode/EventEmitter.ts";
import {
  NotebookDocument,
  NotebookCellData,
  NotebookData,
  NotebookCellOutput,
  NotebookCellOutputItem,
  NotebookRange,
  closeNotebookDocument,
} from "./VsCode/Notebooks.ts";
import { Range } from "./VsCode/Text.ts";
import { Uri } from "./VsCode/Uri.ts";

export { EventEmitter, Uri };
export * from "./VsCode/Notebooks.ts";
export {
  TextDocument,
  TextEditor,
  createTestTextDocument,
  createTestTextEditor,
} from "./VsCode/Text.ts";

/** Applies the same insertion groups that the binding sends to VS Code. */
export const insertNotebookCells: Workspace.Interface["insertNotebookCells"] = (
  document,
  insertions,
) =>
  Effect.sync(() => {
    if (!(document instanceof NotebookDocument)) {
      throw new Error("Expected a test notebook");
    }
    for (const { index, cells } of insertions) {
      document.insertCells(
        index,
        cells.map((cell) => ({ kind: 2, ...cell })),
      );
    }
    return true;
  });

export interface Options {
  readonly extensionUris?: ReadonlyMap<string, vscode.Uri>;
  readonly initialDocuments?: Array<vscode.NotebookDocument>;
  readonly initialActiveNotebookEditor?: Option.Option<vscode.NotebookEditor>;
  readonly initialActiveTextEditor?: Option.Option<vscode.TextEditor>;
  readonly visibleNotebookEditors?: Array<vscode.NotebookEditor>;
  readonly fileSystem?: Map<string, Uint8Array | Error>;
  /** VS Code commands that are recorded and then fail with a defect. */
  readonly rejectedCommands?: ReadonlyArray<string>;
}

/** One-test scripts for behavior that the standard controls cannot express. */
export interface Behavior {
  readonly window?: Partial<Window.Interface>;
  readonly commands?: Partial<Commands.Interface>;
  readonly workspace?: Partial<Workspace.Interface>;
  readonly env?: Partial<Env.Interface>;
}

interface NotebookState {
  readonly documents: ReadonlyArray<vscode.NotebookDocument>;
  readonly active: Option.Option<vscode.NotebookEditor>;
  readonly visible: ReadonlyArray<vscode.NotebookEditor>;
}

export interface CommandExecution {
  readonly command: string;
  readonly args: ReadonlyArray<unknown>;
}

const notebookAffinity: typeof vscode.NotebookControllerAffinity = {
  Default: 1,
  Preferred: 2,
};

interface Controller extends vscode.NotebookController {
  readonly preferred: Set<string>;
  select(notebook: vscode.NotebookDocument, selected: boolean): void;
}

export interface RegisteredSerializer {
  readonly notebookType: string;
  readonly serializer: vscode.NotebookSerializer;
  readonly options: vscode.NotebookDocumentContentOptions | undefined;
}

export interface Snapshot {
  readonly commands: ReadonlyArray<string>;
  readonly serializers: ReadonlyArray<string>;
  readonly controllers: ReadonlyArray<string>;
  readonly executions: ReadonlyArray<CommandExecution>;
  readonly watchedPatterns: readonly string[];
  readonly openNotebookUris: ReadonlyArray<string>;
  readonly activeNotebookUri: Option.Option<string>;
  readonly visibleNotebookUris: ReadonlyArray<string>;
  readonly informationMessages: ReadonlyArray<string>;
  readonly warningMessages: ReadonlyArray<string>;
  readonly errorMessages: ReadonlyArray<string>;
  /** Files written through `workspace.fs`, decoded as UTF-8. */
  readonly files: ReadonlyMap<string, string>;
}

export interface Interface {
  readonly snapshot: Effect.Effect<Snapshot>;
  readonly controllers: Effect.Effect<ReadonlyArray<Controller>>;
  readonly serializers: Effect.Effect<ReadonlyArray<RegisteredSerializer>>;
  readonly setExtensionUris: (
    uris: ReadonlyMap<string, vscode.Uri>,
  ) => Effect.Effect<void>;
  readonly openNotebook: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly closeNotebook: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly notebookChange: (
    event: vscode.NotebookDocumentChangeEvent,
  ) => Effect.Effect<void>;
  readonly setActiveNotebookEditor: (
    editor: Option.Option<vscode.NotebookEditor>,
  ) => Effect.Effect<void>;
  readonly setActiveTextEditor: (
    editor: Option.Option<vscode.TextEditor>,
  ) => Effect.Effect<void>;
  readonly selectInformationMessage: (item: string) => Effect.Effect<void>;
  readonly selectErrorMessage: (item: string) => Effect.Effect<void>;
  readonly selectWarningMessage: (item: string) => Effect.Effect<void>;
  readonly awaitExecutions: (
    predicate: (executions: ReadonlyArray<CommandExecution>) => boolean,
  ) => Effect.Effect<void>;
  readonly awaitInformationMessages: (count: number) => Effect.Effect<void>;
  /** Simulates the webview side of VS Code's renderer channel. */
  readonly rendererMessaging: {
    /** Delivers a message to the extension on behalf of the given editor. */
    readonly send: (
      editor: vscode.NotebookEditor,
      message: unknown,
    ) => Effect.Effect<void>;
    /** Waits for the next reply and identifies the editor it targets. */
    readonly receive: Effect.Effect<Notebooks.RendererMessage>;
  };
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/test/VsCode",
) {}

// One private model backs the production adapter and test controls. Mutable
// handles never leave this closure; callers observe snapshots and transitions.
const makeModel = Effect.fn(function* (options: Options, behavior: Behavior) {
  const initialText =
    options.initialActiveTextEditor ?? Option.none<vscode.TextEditor>();
  const textEditors = yield* SubscriptionRef.make({
    active: initialText,
    visible: Option.toArray(initialText),
  });
  const initialActive = options.initialActiveNotebookEditor ?? Option.none();
  const initialVisible = [
    ...new Set([
      ...(options.visibleNotebookEditors ?? []),
      ...Option.toArray(initialActive),
    ]),
  ];
  const notebooks = yield* SubscriptionRef.make<NotebookState>({
    documents: Array.from(
      new Map(
        [
          ...(options.initialDocuments ?? []),
          ...initialVisible.map((editor) => editor.notebook),
        ].map((document) => [document.uri.toString(), document]),
      ).values(),
    ),
    active: initialActive,
    visible: initialVisible,
  });

  const opens = new EventEmitter<vscode.NotebookDocument>();
  const changes = new EventEmitter<vscode.NotebookDocumentChangeEvent>();
  const closes = new EventEmitter<vscode.NotebookDocument>();

  const commands = yield* Ref.make(HashSet.empty<string>());
  const controllers = new Set<Controller>();
  const rendererMessages = new EventEmitter<Notebooks.RendererMessage>();
  const rendererReplies = yield* Queue.unbounded<Notebooks.RendererMessage>();
  const serializers = yield* Ref.make(HashSet.empty<RegisteredSerializer>());
  const executions = yield* Ref.make<ReadonlyArray<CommandExecution>>([]);
  const executionRevision = yield* SubscriptionRef.make(0);

  const informationMessages = yield* Ref.make<ReadonlyArray<string>>([]);
  const informationMessageRevision = yield* SubscriptionRef.make(0);
  const warningMessages = yield* Ref.make<ReadonlyArray<string>>([]);
  const errorMessages = yield* Ref.make<ReadonlyArray<string>>([]);
  const informationMessageResponses = yield* Queue.unbounded<string>();
  const errorMessageResponses = yield* Queue.unbounded<string>();
  const warningMessageResponses = yield* Queue.unbounded<string>();
  /** Answers a message with the next queued selection, if any. */
  const selectMessageItem = <T extends string>(
    responses: Queue.Queue<string>,
    options: { readonly items?: readonly T[] },
    kind: string,
  ) =>
    Queue.poll(responses).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(Option.none<T>()),
          onSome: (selected) => {
            const item = options.items?.find(
              (candidate) => candidate === selected,
            );
            return item === undefined
              ? Effect.die(`${kind}-message item not found: ${selected}`)
              : Effect.succeed(Option.some(item));
          },
        }),
      ),
    );
  const files = new Map<string, Uint8Array | Error>(options.fileSystem);
  const watchers = new Map<vscode.FileSystemWatcher, string>();

  const commandResultsPubSub =
    yield* PubSub.unbounded<Result.Result<string, string>>();

  const extensions = yield* SubscriptionRef.make(
    options.extensionUris ?? new Map<string, vscode.Uri>(),
  );
  const layer = Layer.succeed(VsCode.Service, {
    subscribeExtensionPath: (id) =>
      Effect.succeed(
        SubscriptionRef.changes(extensions).pipe(
          Stream.map((uris) => uris.get(id)?.fsPath),
          Stream.changes,
        ),
      ),
    // namespaces
    window: {
      activeNotebookEditorChanges: SubscriptionRef.changes(notebooks).pipe(
        Stream.map((state) => Option.getOrUndefined(state.active)),
        Stream.changesWith((a, b) => a === b),
      ),
      createStatusBarItem: () => Effect.succeed(() => Effect.void),
      showQuickPick: () => Effect.succeed(Option.none()),
      showInputBox: () => Effect.succeed(Option.none()),
      showSaveDialog() {
        return Effect.succeed(Option.none());
      },
      showInformationMessage:
        behavior.window?.showInformationMessage ??
        ((message, options = {}) =>
          Ref.update(informationMessages, (messages) => [
            ...messages,
            message,
          ]).pipe(
            Effect.andThen(
              SubscriptionRef.update(
                informationMessageRevision,
                (revision) => revision + 1,
              ),
            ),
            Effect.andThen(
              selectMessageItem(
                informationMessageResponses,
                options,
                "Information",
              ),
            ),
          )),
      showWarningMessage:
        behavior.window?.showWarningMessage ??
        ((message, options = {}) =>
          Ref.update(warningMessages, (messages) => [
            ...messages,
            message,
          ]).pipe(
            Effect.andThen(
              selectMessageItem(warningMessageResponses, options, "Warning"),
            ),
          )),
      showErrorMessage:
        behavior.window?.showErrorMessage ??
        ((message, options = {}) =>
          Ref.update(errorMessages, (messages) => [...messages, message]).pipe(
            Effect.andThen(
              selectMessageItem(errorMessageResponses, options, "Error"),
            ),
          )),
      createLogOutputChannel(name) {
        return Scoped.acquireDisposable(() => {
          const emitter = new EventEmitter<vscode.LogLevel>();
          return {
            name,
            logLevel: 0,
            onDidChangeLogLevel: emitter.event,
            dispose() {
              emitter.dispose();
            },
            append() {},
            appendLine() {},
            replace() {},
            clear() {},
            show() {},
            hide() {},
            trace() {},
            debug() {},
            info() {},
            warn() {},
            error() {},
          };
        });
      },
      getVisibleNotebookEditors: Effect.map(
        SubscriptionRef.get(notebooks),
        (state) => state.visible,
      ),
      getActiveNotebookEditor: Effect.map(
        SubscriptionRef.get(notebooks),
        (state) => state.active,
      ),
      visibleTextDocumentChanges: SubscriptionRef.changes(textEditors).pipe(
        Stream.map((state) => state.visible.map((editor) => editor.document)),
      ),
      visibleNotebookEditorsChanges: SubscriptionRef.changes(notebooks).pipe(
        Stream.map((state) => state.visible),
        Stream.changesWith((left, right) => left === right),
      ),
      getActiveTextEditor: Effect.map(
        SubscriptionRef.get(textEditors),
        (state) => state.active,
      ),
      closeTextEditorTab: () => Effect.void,
      ...behavior.window,
    },
    commands: {
      subscribeToCommands: PubSub.subscribe(commandResultsPubSub),
      executeVSCode(command, ...args) {
        return Ref.update(executions, (arr) => [
          ...arr,
          { command, args },
        ]).pipe(
          Effect.andThen(
            SubscriptionRef.update(
              executionRevision,
              (revision) => revision + 1,
            ),
          ),
          Effect.andThen(
            options.rejectedCommands?.includes(command)
              ? Effect.die(new Error(`VS Code rejected command: ${command}`))
              : Effect.void,
          ),
        );
      },
      register(definition) {
        const name = commandId(definition.command);
        return Effect.gen(function* () {
          yield* Ref.update(commands, HashSet.add<string>(name));
          yield* Effect.addFinalizer(() =>
            Ref.update(commands, HashSet.remove<string>(name)),
          );
        });
      },
      ...behavior.commands,
    },
    workspace: {
      fs: {
        writeFile(uri: vscode.Uri, contents: Uint8Array) {
          return Effect.sync(() => {
            files.set(uri.toString(), contents);
            return true;
          });
        },
      },
      getWorkspaceFolders: Effect.succeed([]),
      subscribeConfigurationChanges: Effect.succeed(Stream.never),
      subscribeWorkspaceFolderChanges: Effect.succeed(Stream.never),
      createFileSystemWatcher: (pattern) =>
        Scoped.acquireDisposable(() => {
          const watcher: vscode.FileSystemWatcher = {
            ignoreCreateEvents: false,
            ignoreChangeEvents: false,
            ignoreDeleteEvents: false,
            onDidCreate: new EventEmitter<vscode.Uri>().event,
            onDidChange: new EventEmitter<vscode.Uri>().event,
            onDidDelete: new EventEmitter<vscode.Uri>().event,
            dispose() {
              watchers.delete(watcher);
            },
          };
          watchers.set(watcher, pattern);
          return watcher;
        }),
      getNotebookDocuments: Effect.map(
        SubscriptionRef.get(notebooks),
        (state) => Array.from(state.documents),
      ),
      getTextDocuments: Effect.map(SubscriptionRef.get(textEditors), (state) =>
        state.visible.map((editor) => editor.document),
      ),
      getConfiguration() {
        return Effect.succeed({
          get: () => undefined,
          has: () => false,
          inspect: () => undefined,
          async update() {},
        });
      },
      registerNotebookSerializer(notebookType, impl, options) {
        return Effect.acquireRelease(
          Effect.gen(function* () {
            const serializer = {
              notebookType,
              serializer: yield* Workspace.makeNotebookSerializer(impl),
              options,
            };
            yield* Ref.update(serializers, HashSet.add(serializer));
            return serializer;
          }),
          (serializer) => Ref.update(serializers, HashSet.remove(serializer)),
        );
      },
      watchNotebooks: Workspace.makeWatchNotebooks({
        get notebookDocuments() {
          return SubscriptionRef.getUnsafe(notebooks).documents;
        },
        onDidOpenNotebookDocument: opens.event,
        onDidChangeNotebookDocument: changes.event,
        onDidCloseNotebookDocument: closes.event,
      }),
      subscribeNotebookCloses: Scoped.subscribeEvent<vscode.NotebookDocument>(
        closes.event,
      ),
      insertNotebookCells,
      ...behavior.workspace,
    },
    env: {
      appName: "Marimo Test",
      appHost: "desktop",
      machineId: "mock-machine-id",
      createTelemetryLogger(sender, loggerOptions) {
        const withCommon = (data: Record<string, unknown> = {}) => ({
          ...data,
          ...loggerOptions?.additionalCommonProperties,
        });
        return Scoped.acquireDisposable(() => ({
          isUsageEnabled: true,
          isErrorsEnabled: true,
          onDidChangeEnableStates: () => ({ dispose() {} }),
          logUsage(eventName, data) {
            sender.sendEventData(eventName, withCommon(data));
          },
          logError(eventNameOrError, data) {
            if (typeof eventNameOrError === "string") {
              sender.sendEventData(eventNameOrError, withCommon(data));
            } else {
              sender.sendErrorData(eventNameOrError, withCommon(data));
            }
          },
          dispose() {},
        }));
      },
      ...behavior.env,
    },
    languages: {
      createDiagnosticCollection: () =>
        Effect.succeed({ set: () => Effect.void }),
      registerCodeLensProvider: () => Effect.void,
      registerDocumentFormatter: () => Effect.void,
      registerRangeFormatter: () => Effect.void,
      registerDocumentProviders: () => Effect.void,
      registerCodeActions: () => Effect.void,
    },
    notebooks: {
      registerController: Notebooks.makeRegisterController(
        CellOutput.make({
          NotebookCellOutput,
          NotebookCellOutputItem,
        }),
        notebookAffinity,
        ({ id, notebookType, label }) => {
          const emitter = new EventEmitter<{
            notebook: vscode.NotebookDocument;
            selected: boolean;
          }>();
          const controller: Controller = {
            id,
            notebookType,
            label,
            onDidChangeSelectedNotebooks: emitter.event,
            select: (notebook, selected) =>
              emitter.fire({ notebook, selected }),
            dispose() {
              controllers.delete(controller);
              emitter.dispose();
            },
            createNotebookCellExecution(cell) {
              return {
                start() {},
                end() {},
                async appendOutput() {},
                async clearOutput() {},
                async appendOutputItems() {},
                executionOrder: undefined,
                token: {
                  isCancellationRequested: false,
                  onCancellationRequested() {
                    return { dispose: () => {} };
                  },
                },
                async replaceOutput() {},
                async replaceOutputItems() {},
                cell,
              };
            },
            executeHandler() {},
            preferred: new Set(),
            updateNotebookAffinity(document, affinity) {
              if (affinity === notebookAffinity.Preferred) {
                controller.preferred.add(document.uri.toString());
              } else {
                controller.preferred.delete(document.uri.toString());
              }
            },
          };
          controllers.add(controller);
          return controller;
        },
      ),
      createRendererMessaging() {
        return Effect.succeed(
          Notebooks.makeRendererMessaging({
            postMessage(message: unknown, editor) {
              return Promise.resolve(
                editor !== undefined &&
                  Queue.offerUnsafe(rendererReplies, { editor, message }),
              );
            },
            onDidReceiveMessage: rendererMessages.event,
          }),
        );
      },
    },
    NotebookData,
    NotebookCellData,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    NotebookCellKind: {
      Markup: 1,
      Code: 2,
    },
    NotebookRange,
    Range,
    NotebookEditorRevealType: {
      Default: 0,
      InCenter: 1,
      InCenterIfOutsideViewport: 2,
      AtTop: 3,
    },
    Uri,
    // helper
    utils: {
      parseUri(value: string) {
        return Result.try({
          try: () => Uri.parse(value, /* strict */ true),
          catch: (cause) => new VsCode.ParseUriError({ cause }),
        });
      },
    },
  });

  const setActiveNotebookEditor: Interface["setActiveNotebookEditor"] = (
    editor,
  ) =>
    SubscriptionRef.update(notebooks, (state) => ({
      ...state,
      active: editor,
      visible:
        Option.isSome(editor) && !state.visible.includes(editor.value)
          ? [...state.visible, editor.value]
          : state.visible,
    }));

  const rendererMessaging: Interface["rendererMessaging"] = {
    send: (editor, message) =>
      Effect.sync(() => rendererMessages.fire({ editor, message })),
    receive: Queue.take(rendererReplies),
  };

  const setActiveTextEditor: Interface["setActiveTextEditor"] = (editor) =>
    SubscriptionRef.update(textEditors, (state) => ({
      active: editor,
      visible:
        Option.isSome(editor) && !state.visible.includes(editor.value)
          ? [...state.visible, editor.value]
          : state.visible,
    }));

  const addNotebookDocument = (doc: vscode.NotebookDocument) =>
    SubscriptionRef.update(notebooks, (state) => ({
      ...state,
      // A URI has one current opening. Preserve object identity so a late
      // close for an older opening cannot remove its replacement.
      documents: [
        ...state.documents.filter(
          (current) => current.uri.toString() !== doc.uri.toString(),
        ),
        doc,
      ],
    }));
  const removeNotebookDocument = (doc: vscode.NotebookDocument) =>
    SubscriptionRef.update(notebooks, (state) => ({
      documents: state.documents.filter((current) => current !== doc),
      active: Option.filter(state.active, (editor) => editor.notebook !== doc),
      visible: state.visible.filter((editor) => editor.notebook !== doc),
    }));
  const notebookChange: Interface["notebookChange"] = (event) =>
    Effect.sync(() => changes.fire(event));
  const openNotebook: Interface["openNotebook"] = (doc) =>
    addNotebookDocument(doc).pipe(
      Effect.andThen(Effect.sync(() => opens.fire(doc))),
      Effect.uninterruptible,
    );
  const closeNotebook: Interface["closeNotebook"] = (doc) =>
    Effect.sync(() => closeNotebookDocument(doc)).pipe(
      Effect.andThen(removeNotebookDocument(doc)),
      Effect.andThen(Effect.sync(() => closes.fire(doc))),
      Effect.uninterruptible,
    );

  const snapshot = Effect.gen(function* () {
    const currentCommands = yield* Ref.get(commands);
    const currentSerializers = yield* Ref.get(serializers);
    const currentExecutions = yield* Ref.get(executions);
    const currentInformationMessages = yield* Ref.get(informationMessages);
    const currentWarningMessages = yield* Ref.get(warningMessages);
    const currentErrorMessages = yield* Ref.get(errorMessages);
    const {
      documents: currentDocuments,
      active: currentActiveEditor,
      visible: currentVisibleEditors,
    } = yield* SubscriptionRef.get(notebooks);

    return {
      commands: Array.from(currentCommands).toSorted(),
      serializers: Array.from(
        currentSerializers,
        (entry) => entry.notebookType,
      ).toSorted(),
      controllers: Array.from(controllers, (entry) => entry.id).toSorted(),
      executions: currentExecutions.map((entry) => ({
        command: entry.command,
        args: [...entry.args],
      })),
      watchedPatterns: Array.from(watchers.values()),
      openNotebookUris: Array.from(currentDocuments, (document) =>
        document.uri.toString(),
      ).toSorted(),
      activeNotebookUri: Option.map(currentActiveEditor, (editor) =>
        editor.notebook.uri.toString(),
      ),
      visibleNotebookUris: currentVisibleEditors
        .map((editor) => editor.notebook.uri.toString())
        .toSorted(),
      informationMessages: [...currentInformationMessages],
      warningMessages: [...currentWarningMessages],
      errorMessages: [...currentErrorMessages],
      files: new Map(
        Array.from(files).flatMap(([key, value]) =>
          value instanceof Error
            ? []
            : [[key, new TextDecoder().decode(value)] as const],
        ),
      ),
    } satisfies Snapshot;
  });

  const testService = Service.of({
    snapshot,
    controllers: Effect.sync(() => Array.from(controllers)),
    serializers: Effect.map(Ref.get(serializers), (items) => Array.from(items)),
    setExtensionUris: (uris) => SubscriptionRef.set(extensions, uris),
    openNotebook,
    closeNotebook,
    notebookChange,
    setActiveNotebookEditor,
    setActiveTextEditor,
    selectInformationMessage: (item) =>
      Queue.offer(informationMessageResponses, item),
    selectErrorMessage: (item) => Queue.offer(errorMessageResponses, item),
    selectWarningMessage: (item) => Queue.offer(warningMessageResponses, item),
    awaitExecutions: (predicate) =>
      SubscriptionRef.changes(executionRevision).pipe(
        Stream.mapEffect(() => Ref.get(executions)),
        Stream.filter(predicate),
        Stream.runHead,
        Effect.asVoid,
      ),
    awaitInformationMessages: (count) =>
      SubscriptionRef.changes(informationMessageRevision).pipe(
        Stream.mapEffect(() => Ref.get(informationMessages)),
        Stream.filter((messages) => messages.length >= count),
        Stream.runHead,
        Effect.asVoid,
      ),
    rendererMessaging,
  });

  return Layer.merge(layer, Layer.succeed(Service, testService));
});

export const layerWith = (options: Options, behavior: Behavior = {}) =>
  Layer.unwrap(makeModel(options, behavior));
export const layer = layerWith({});
