/**
 * Connects one notebook webview to the extension's renderer RPC server.
 *
 * @module
 */
import { Context, Effect, Layer, Queue } from "effect";
import {
  RpcClient,
  type RpcClientError,
  RpcMessage,
  RpcSerialization,
} from "effect/rpc";
import type * as vscode from "vscode-notebook-renderer";

import * as Protocol from "./Protocol.ts";

/** The renderer RPC methods available to a webview. */
export type Interface = RpcClient.FromGroup<
  typeof Protocol.Rpcs,
  RpcClientError.RpcClientError
>;

/** Provides the RPC client shared by all outputs in one webview. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/RendererClient",
) {}

/**
 * Builds a client over the messaging channel supplied by VS Code.
 *
 * The renderer must declare `requiresMessaging: "always"`. The reply listener
 * is active before the first request and is removed when the layer closes.
 */
export const layer = (
  channel: Pick<
    vscode.RendererContext<unknown>,
    "postMessage" | "onDidReceiveMessage"
  >,
) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const post = channel.postMessage?.bind(channel);
      const listen = channel.onDidReceiveMessage?.bind(channel);
      if (!post || !listen) {
        return yield* Effect.die(
          'Expected {"requiresMessaging": "always"} for marimo outputs.',
        );
      }

      const replies = yield* Effect.acquireRelease(
        Queue.unbounded<RpcMessage.FromServerEncoded>(),
        Queue.shutdown,
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => listen((frame) => Queue.offerUnsafe(replies, frame))),
        (listener) => Effect.sync(() => listener.dispose()),
      );

      const client = yield* RpcClient.make(Protocol.Rpcs, {
        // A reloaded webview can receive replies addressed to its predecessor.
        generateRequestId: () => RpcMessage.RequestId(crypto.randomUUID()),
      }).pipe(
        Effect.provideService(RpcClient.Protocol, {
          codecFor: RpcSerialization.json.codecFor,
          supportsAck: false,
          supportsTransferables: false,
          send: (_, frame) => Effect.sync(() => post(frame)),
          run: (_, receive) =>
            Queue.take(replies).pipe(Effect.flatMap(receive), Effect.forever),
        }),
      );
      return Service.of(client);
    }),
  );
