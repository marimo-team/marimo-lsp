import {
  Cause,
  Context,
  Data,
  Effect,
  Equal,
  Fiber,
  FiberMap,
  Layer,
  Scope,
  Stream,
} from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as CellExecution from "./CellExecution.ts";
import * as VsCodeInterop from "./VsCodeInterop.ts";

/**
 * Reports a failed send to a notebook renderer.
 *
 * `NotDelivered` means VS Code found no recipient. `Rejected` preserves
 * the error from VS Code so the caller can report it.
 */
export class RendererMessagingError extends Data.TaggedError(
  "Notebooks.RendererMessagingError",
)<{
  readonly reason:
    | { readonly _tag: "NotDelivered" }
    | { readonly _tag: "Rejected"; readonly cause: unknown };
}> {}

/** Pairs a renderer message with the editor that sent or received it. */
export interface RendererMessage {
  readonly editor: vscode.NotebookEditor;
  /** The receiver decodes the message according to its renderer protocol. */
  readonly message: unknown;
}

/** Exchanges messages with the editors that use one notebook renderer. */
export interface RendererMessaging {
  /** Starts buffering incoming messages until the caller's scope closes. */
  readonly subscribeMessages: Effect.Effect<
    Stream.Stream<RendererMessage>,
    never,
    Scope.Scope
  >;
  /** Sends a message only to the specified editor, even when the notebook is split. */
  readonly postMessage: (
    message: unknown,
    editor: vscode.NotebookEditor,
  ) => Effect.Effect<void, RendererMessagingError>;
}

/** Wraps a VS Code channel and defers listener registration until subscription. */
export function makeRendererMessaging(
  channel: vscode.NotebookRendererMessaging,
): RendererMessaging {
  const postMessage = Effect.fn("Notebooks.postMessage")(function* (
    message: unknown,
    editor: vscode.NotebookEditor,
  ) {
    const accepted = yield* Effect.tryPromise({
      try: () => channel.postMessage(message, editor),
      catch: (cause) =>
        new RendererMessagingError({ reason: { _tag: "Rejected", cause } }),
    });
    if (accepted) {
      return undefined;
    }
    return yield* new RendererMessagingError({
      reason: { _tag: "NotDelivered" },
    });
  });

  return {
    postMessage,
    subscribeMessages: VsCodeInterop.subscribeEvent(
      channel.onDidReceiveMessage,
    ),
  };
}

export interface Controller {
  readonly id: string;
  readonly outputs: CellExecution.Outputs;
  readonly execution: (cell: vscode.NotebookCell) => CellExecution.Execution;
}

export interface ControllerOptions {
  readonly id: string;
  readonly notebookType: string;
  readonly label: string;
  readonly description: string;
  readonly supportedLanguages: readonly string[];
  readonly execute: (
    cells: readonly vscode.NotebookCell[],
  ) => Effect.Effect<void>;
  readonly interrupt: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  /** Runs once per selected document until deselection or controller removal. */
  readonly onSelected: (
    document: vscode.NotebookDocument,
    controller: Controller,
  ) => Effect.Effect<void>;
}

/** Adapts scoped controller acquisition to the same callbacks in VS Code and tests. */
export const makeRegisterController = (
  outputs: CellExecution.Outputs,
  create: (
    options: ControllerOptions,
  ) => Effect.Effect<vscode.NotebookController, never, Scope.Scope>,
) =>
  Effect.fn("Notebooks.registerController")(function* (
    options: ControllerOptions,
  ) {
    const controller = yield* create(options);
    controller.description = options.description;
    controller.supportedLanguages = [...options.supportedLanguages];
    const context = yield* Effect.context();
    const scope = yield* Effect.scope;
    // Removing the controller cancels the handler. VS Code should see a
    // completed callback on cancellation, while defects still reject it.
    const runHandler = (handler: Effect.Effect<void>) =>
      handler.pipe(
        Effect.forkIn(scope),
        Effect.flatMap(Fiber.join),
        Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.void),
        Effect.runPromiseWith(context),
      );

    controller.executeHandler = (cells) =>
      runHandler(Effect.suspend(() => options.execute(cells)));
    controller.interruptHandler = (document) =>
      runHandler(Effect.suspend(() => options.interrupt(document)));

    const selectedController: Controller = {
      id: controller.id,
      outputs,
      execution: (cell) =>
        CellExecution.make(() => controller.createNotebookCellExecution(cell)),
    };
    const selections = yield* FiberMap.make<
      vscode.NotebookDocument,
      void,
      never
    >();
    const changes = yield* VsCodeInterop.subscribeEvent(
      controller.onDidChangeSelectedNotebooks,
    );
    yield* changes.pipe(
      Stream.runForEach(({ notebook, selected }) => {
        const key = Equal.byReferenceUnsafe(notebook);
        if (!selected) return FiberMap.remove(selections, key);
        return FiberMap.run(
          selections,
          key,
          Effect.suspend(() =>
            options.onSelected(notebook, selectedController),
          ),
          { onlyIfMissing: true },
        ).pipe(Effect.asVoid);
      }),
      Effect.forkScoped,
    );
  });

export interface Interface {
  /** Opens a channel for a renderer ID declared in the extension manifest. */
  readonly createRendererMessaging: (
    rendererId: string,
  ) => Effect.Effect<RendererMessaging>;
  /** Cancels handlers and selection work when the registration scope closes. */
  readonly registerController: (
    options: ControllerOptions,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Notebooks",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const api = vscode.notebooks;

    const createRendererMessaging = Effect.fn(
      "Notebooks.createRendererMessaging",
    )((rendererId: string) =>
      Effect.sync(() =>
        makeRendererMessaging(api.createRendererMessaging(rendererId)),
      ),
    );

    const registerController = makeRegisterController(
      CellExecution.makeOutputs(vscode),
      ({ id, notebookType, label }) =>
        VsCodeInterop.acquireDisposable(() =>
          api.createNotebookController(id, notebookType, label),
        ),
    );

    return Service.of({
      createRendererMessaging,
      registerController,
    });
  }),
);
