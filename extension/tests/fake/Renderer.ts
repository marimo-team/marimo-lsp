import { Context, Effect, Layer, Queue } from "effect";

import * as Client from "../../src/renderer/Client.ts";
import { EventEmitter } from "./VsCode/EventEmitter.ts";

/** A webview client with the extension side of its messaging channel exposed to tests. */
export class Service extends Context.Service<
  Service,
  {
    readonly client: Layer.Layer<Client.Service>;
    readonly receive: Effect.Effect<unknown>;
    readonly reply: (frame: unknown) => void;
  }
>()("@marimo/test/Renderer") {}

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const outgoing = yield* Queue.unbounded<unknown>();
    const replies = new EventEmitter<unknown>();
    const client = Client.layer({
      onDidReceiveMessage: replies.event,
      postMessage(frame) {
        Queue.offerUnsafe(outgoing, frame);
      },
    });
    return Layer.succeed(Service, {
      client,
      receive: Queue.take(outgoing),
      reply: (frame) => replies.fire(frame),
    });
  }),
);
