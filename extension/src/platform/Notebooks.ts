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

import * as CellExecution from "./Notebooks/CellExecution.ts";
import * as CellOutput from "./Notebooks/CellOutput.ts";
import * as Scoped from "./VsCode/Scoped.ts";

export type {
  Interface as CellExecution,
  State as CellExecutionState,
} from "./Notebooks/CellExecution.ts";
export type { Interface as CellOutput } from "./Notebooks/CellOutput.ts";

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
    subscribeMessages: Scoped.subscribeEvent(channel.onDidReceiveMessage),
  };
}

type SelectionHandler = (
  document: vscode.NotebookDocument,
) => Effect.Effect<void, never, Scope.Scope>;

export interface Controller {
  readonly id: string;
  readonly outputs: CellOutput.Interface;
  /**
   * Runs a scoped effect for each selected document until it finishes or the document is deselected.
   *
   * Call once per controller to consume selections buffered since registration.
   */
  readonly whileSelected: (
    run: SelectionHandler,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Recommends this controller in the picker without changing the selection. */
  readonly setPreferred: (
    document: vscode.NotebookDocument,
    preferred: boolean,
  ) => Effect.Effect<void>;
  readonly execution: (cell: vscode.NotebookCell) => CellExecution.Interface;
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
}

/** Registers handlers and disposes the controller when the caller's scope closes. */
export const makeRegisterController = (
  outputs: CellOutput.Interface,
  affinity: typeof vscode.NotebookControllerAffinity,
  create: (options: ControllerOptions) => vscode.NotebookController,
) =>
  Effect.fn("Notebooks.registerController")(function* (
    options: ControllerOptions,
  ) {
    const controller = yield* Scoped.acquireDisposable(() => create(options));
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

    const changes = yield* Scoped.subscribeEvent(
      controller.onDidChangeSelectedNotebooks,
    );
    const whileSelected = Effect.fn("Notebooks.whileSelected")(
      function* (run: SelectionHandler) {
        const selections = yield* FiberMap.make<
          vscode.NotebookDocument,
          void,
          never
        >();
        yield* Stream.runForEach(changes, ({ notebook, selected }) => {
          const key = Equal.byReferenceUnsafe(notebook);
          if (!selected) {
            return FiberMap.remove(selections, key);
          }
          return FiberMap.run(
            selections,
            key,
            Effect.scoped(Effect.suspend(() => run(notebook))),
            { onlyIfMissing: true },
          ).pipe(Effect.asVoid);
        });
      },
      (watch) => watch.pipe(Effect.scoped, Effect.forkScoped, Effect.asVoid),
    );

    return {
      id: controller.id,
      outputs,
      whileSelected,
      setPreferred: (document, preferred) =>
        Effect.sync(() =>
          controller.updateNotebookAffinity(
            document,
            preferred ? affinity.Preferred : affinity.Default,
          ),
        ),
      execution: (cell) =>
        CellExecution.make(() => controller.createNotebookCellExecution(cell)),
    } satisfies Controller;
  });

export interface Interface {
  /** Opens a channel for a renderer ID declared in the extension manifest. */
  readonly createRendererMessaging: (
    rendererId: string,
  ) => Effect.Effect<RendererMessaging>;
  /** Buffers selection changes immediately and disposes the controller when the scope closes. */
  readonly registerController: (
    options: ControllerOptions,
  ) => Effect.Effect<Controller, never, Scope.Scope>;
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
      CellOutput.make(vscode),
      vscode.NotebookControllerAffinity,
      ({ id, notebookType, label }) =>
        api.createNotebookController(id, notebookType, label),
    );

    return Service.of({
      createRendererMessaging,
      registerController,
    });
  }),
);
