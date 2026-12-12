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
import * as VsCode from "../../src/platform/VsCode.ts";
import * as VsCodeInterop from "../../src/platform/VsCodeInterop.ts";
import * as Window from "../../src/platform/Window.ts";
import * as Workspace from "../../src/platform/Workspace.ts";
import {
  NotebookCellData,
  NotebookData,
  NotebookCellOutput,
  NotebookCellOutputItem,
  NotebookRange,
  NotebookEdit,
  Uri,
  WorkspaceEdit,
  EventEmitter,
  closeNotebookDocument,
} from "./VsCodeValues.ts";

export * from "./VsCodeValues.ts";

export interface Options {
  readonly initialDocuments?: Array<vscode.NotebookDocument>;
  readonly initialActiveNotebookEditor?: Option.Option<vscode.NotebookEditor>;
  readonly initialActiveTextEditor?: Option.Option<vscode.TextEditor>;
  readonly visibleNotebookEditors?: Array<vscode.NotebookEditor>;
  readonly fileSystem?: Map<string, Uint8Array | Error>;
  readonly installedExtensions?: ReadonlyArray<string>;
  /** Install folders by extension ID, for installed extensions that need one. */
  readonly extensionPaths?: Readonly<Record<string, string>>;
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

export interface AffinityUpdate {
  readonly controllerId: string;
  readonly notebookUri: string;
  readonly affinity: vscode.NotebookControllerAffinity;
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
  readonly affinityUpdates: ReadonlyArray<AffinityUpdate>;
  readonly workspaceEdits: ReadonlyArray<vscode.WorkspaceEdit>;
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
  readonly controllers: Effect.Effect<ReadonlyArray<vscode.NotebookController>>;
  readonly controllerChanges: Stream.Stream<
    ReadonlyArray<vscode.NotebookController>
  >;
  readonly affinityChanges: Stream.Stream<ReadonlyArray<AffinityUpdate>>;
  readonly serializers: Effect.Effect<ReadonlyArray<RegisteredSerializer>>;
  readonly openNotebook: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly closeNotebook: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly notebookChange: (
    event: vscode.NotebookDocumentChangeEvent,
  ) => Effect.Effect<boolean>;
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
  readonly selectNotebookController: (
    controllerId: string,
    notebook: vscode.NotebookDocument,
    selected: boolean,
  ) => Effect.Effect<void>;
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

  const documentChanges =
    yield* PubSub.unbounded<vscode.NotebookDocumentChangeEvent>();

  const documentLifecycle =
    yield* PubSub.unbounded<Workspace.NotebookLifecycleEvent>();

  const commands = yield* Ref.make(HashSet.empty<string>());
  const controllers = yield* SubscriptionRef.make(
    HashSet.empty<vscode.NotebookController>(),
  );
  const controllerSelectionEmitters = new Map<
    string,
    EventEmitter<{
      notebook: vscode.NotebookDocument;
      selected: boolean;
    }>
  >();
  const rendererMessages = new EventEmitter<Notebooks.RendererMessage>();
  const rendererReplies = yield* Queue.unbounded<Notebooks.RendererMessage>();
  const serializers = yield* Ref.make(
    HashSet.empty<{
      notebookType: string;
      serializer: vscode.NotebookSerializer;
      options: vscode.NotebookDocumentContentOptions | undefined;
    }>(),
  );
  const executions = yield* Ref.make<ReadonlyArray<CommandExecution>>([]);
  const executionRevision = yield* SubscriptionRef.make(0);

  const affinityUpdates = yield* SubscriptionRef.make<
    ReadonlyArray<AffinityUpdate>
  >([]);
  const workspaceEdits = yield* Ref.make<ReadonlyArray<vscode.WorkspaceEdit>>(
    [],
  );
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
  const context = yield* Effect.context();

  const commandResultsPubSub =
    yield* PubSub.unbounded<Result.Result<string, string>>();

  const layer = Layer.succeed(VsCode.Service, {
    // namespaces
    window: {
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
        return VsCodeInterop.acquireDisposable(() => {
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
              serializer: impl,
              options: options ?? undefined,
            };
            yield* Ref.update(serializers, HashSet.add(serializer));
            return serializer;
          }),
          (serializer) => Ref.update(serializers, HashSet.remove(serializer)),
        );
      },
      subscribeNotebookChanges: Effect.map(
        PubSub.subscribe(documentChanges),
        Stream.fromSubscription,
      ),
      // Mirrors the real implementation's guarantee: the subscription is
      // live and the snapshot captured before the effect completes, so an
      // open or close published afterwards cannot be lost.
      subscribeNotebookLifecycle: Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(documentLifecycle);
        const { documents } = yield* SubscriptionRef.get(notebooks);
        return Stream.concat(
          Stream.fromIterable(
            Array.from(documents, (document) => ({
              type: "opened" as const,
              document,
            })),
          ),
          Stream.fromSubscription(subscription),
        );
      }),
      applyEdit(edit) {
        return Ref.update(workspaceEdits, (current) => [...current, edit]).pipe(
          Effect.as(true),
        );
      },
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
        return VsCodeInterop.acquireDisposable(() => ({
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
    notebooks: {
      createNotebookController(id, notebookType, label) {
        return Effect.acquireRelease(
          Effect.gen(function* () {
            const emitter = new EventEmitter();
            const controller: vscode.NotebookController = {
              id,
              notebookType,
              label,
              onDidChangeSelectedNotebooks: emitter.event,
              dispose: () => emitter.dispose(),
              createNotebookCellExecution() {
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
                  get cell(): vscode.NotebookCell {
                    throw new Error(
                      "CellExecution.cell not implemented in VsCodeTest.",
                    );
                  },
                };
              },
              executeHandler() {},
              updateNotebookAffinity(
                notebook: vscode.NotebookDocument,
                affinity: vscode.NotebookControllerAffinity,
              ) {
                Effect.runSyncWith(context)(
                  SubscriptionRef.update(affinityUpdates, (updates) => [
                    ...updates,
                    {
                      controllerId: id,
                      notebookUri: notebook.uri.toString(),
                      affinity,
                    },
                  ]),
                );
              },
            };
            controllerSelectionEmitters.set(id, emitter);
            yield* SubscriptionRef.update(controllers, HashSet.add(controller));
            return controller;
          }),
          (controller) =>
            Effect.gen(function* () {
              controllerSelectionEmitters.delete(controller.id);
              yield* Effect.sync(() => controller.dispose());
              yield* SubscriptionRef.update(
                controllers,
                HashSet.remove(controller),
              );
            }),
        );
      },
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
    NotebookCellKind: {
      Markup: 1,
      Code: 2,
    },
    NotebookCellOutput,
    NotebookCellOutputItem,
    NotebookEdit,
    NotebookRange,
    NotebookEditorRevealType: {
      Default: 0,
      InCenter: 1,
      InCenterIfOutsideViewport: 2,
      AtTop: 3,
    },
    WorkspaceEdit,
    Uri,
    extensions: {
      getExtension: <T = unknown>(extensionId: string) =>
        options.installedExtensions?.includes(extensionId)
          ? // Only identity matters to callers here; the rest of the
            // Extension surface is not exercised by tests.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            Option.some({
              id: extensionId,
              extensionPath: options.extensionPaths?.[extensionId] ?? "",
            } as vscode.Extension<T>)
          : Option.none<vscode.Extension<T>>(),
    },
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

  const selectNotebookController: Interface["selectNotebookController"] = (
    controllerId,
    notebook,
    selected,
  ) =>
    Effect.sync(() => {
      const emitter = controllerSelectionEmitters.get(controllerId);
      if (emitter === undefined) {
        throw new Error(
          `Notebook controller is not registered: ${controllerId}`,
        );
      }
      emitter.fire({ notebook, selected });
    });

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
    PubSub.publish(documentChanges, event);
  const openNotebook: Interface["openNotebook"] = (doc) =>
    addNotebookDocument(doc).pipe(
      Effect.andThen(
        PubSub.publish(documentLifecycle, {
          type: "opened" as const,
          document: doc,
        }),
      ),
      Effect.asVoid,
      Effect.uninterruptible,
    );
  const closeNotebook: Interface["closeNotebook"] = (doc) =>
    Effect.sync(() => closeNotebookDocument(doc)).pipe(
      Effect.andThen(removeNotebookDocument(doc)),
      Effect.andThen(
        PubSub.publish(documentLifecycle, {
          type: "closed" as const,
          document: doc,
        }),
      ),
      Effect.asVoid,
      Effect.uninterruptible,
    );

  const snapshot = Effect.gen(function* () {
    const currentCommands = yield* Ref.get(commands);
    const currentSerializers = yield* Ref.get(serializers);
    const currentControllers = yield* SubscriptionRef.get(controllers);
    const currentExecutions = yield* Ref.get(executions);
    const currentAffinityUpdates = yield* SubscriptionRef.get(affinityUpdates);
    const currentWorkspaceEdits = yield* Ref.get(workspaceEdits);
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
      controllers: Array.from(
        currentControllers,
        (entry) => entry.id,
      ).toSorted(),
      executions: currentExecutions.map((entry) => ({
        command: entry.command,
        args: [...entry.args],
      })),
      affinityUpdates: currentAffinityUpdates.map((entry) => ({ ...entry })),
      workspaceEdits: [...currentWorkspaceEdits],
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
    controllers: Effect.map(SubscriptionRef.get(controllers), (items) =>
      Array.from(items),
    ),
    controllerChanges: SubscriptionRef.changes(controllers).pipe(
      Stream.map((items) => Array.from(items)),
    ),
    affinityChanges: SubscriptionRef.changes(affinityUpdates),
    serializers: Effect.map(Ref.get(serializers), (items) => Array.from(items)),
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
    selectNotebookController,
    rendererMessaging,
  });

  return Layer.merge(layer, Layer.succeed(Service, testService));
});

export const layerWith = (options: Options, behavior: Behavior = {}) =>
  Layer.unwrap(makeModel(options, behavior));
export const layer = layerWith({});
