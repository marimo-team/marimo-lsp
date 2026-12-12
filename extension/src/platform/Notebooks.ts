import { Context, Data, Effect, Layer, Scope, Stream } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import { acquireDisposable } from "../lib/acquireDisposable.ts";
import { subscribeEvent } from "../lib/subscribeEvent.ts";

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
    subscribeMessages: subscribeEvent(channel.onDidReceiveMessage),
  };
}

export interface Interface {
  /** Opens a channel for a renderer ID declared in the extension manifest. */
  readonly createRendererMessaging: (
    rendererId: string,
  ) => Effect.Effect<RendererMessaging>;
  readonly createNotebookController: (
    id: string,
    notebookType: string,
    label: string,
  ) => Effect.Effect<
    Omit<vscode.NotebookController, "dispose">,
    never,
    Scope.Scope
  >;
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

    const createNotebookController = Effect.fn(
      "Notebooks.createNotebookController",
    )(function* (id: string, notebookType: string, label: string) {
      return yield* acquireDisposable(() =>
        api.createNotebookController(id, notebookType, label),
      );
    });

    return Service.of({
      createRendererMessaging,
      createNotebookController,
    });
  }),
);
