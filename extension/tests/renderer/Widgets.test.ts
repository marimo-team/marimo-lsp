import * as Vitest from "@effect/vitest";
import { Effect, Layer, Queue, Schema } from "effect";
import { vi } from "vite-plus/test";

import * as Client from "../../src/renderer/Client.ts";
import * as Frontend from "../../src/renderer/marimo-frontend.ts";
import * as Widgets from "../../src/renderer/Widgets.ts";
import { EventEmitter } from "../fake/VsCodeValues.ts";

const stop = vi.hoisted(() => vi.fn());
vi.mock("../../src/renderer/marimo-frontend.ts", () => ({
  initialize: () => stop,
  applyWidgetEvent: vi.fn(),
}));

Vitest.it.effect(
  "applies widget events and cancels the subscription when the webview closes",
  Effect.fn(function* () {
    const outgoing = yield* Queue.unbounded<unknown>();
    const applied = yield* Queue.unbounded<unknown>();
    vi.mocked(Frontend.applyWidgetEvent).mockImplementation(async (event) => {
      Queue.offerUnsafe(applied, event);
    });
    const replies = new EventEmitter<unknown>();
    const client = Client.layer({
      onDidReceiveMessage: replies.event,
      postMessage(frame) {
        Queue.offerUnsafe(outgoing, frame);
      },
    });

    const watchID = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(Widgets.layer.pipe(Layer.provide(client)));
        const { id } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            tag: Schema.Literal("WatchWidgets"),
            id: Schema.String,
          }),
        )(yield* Queue.take(outgoing));
        const event = { _tag: "ElementsRemoved", cellId: "old" };
        replies.fire({ _tag: "Chunk", requestId: id, values: [event] });
        Vitest.expect(yield* Queue.take(applied)).toEqual(event);
        return id;
      }),
    );
    Vitest.expect(stop).toHaveBeenCalledOnce();
    Vitest.expect(yield* Queue.take(outgoing)).toMatchObject({
      _tag: "Interrupt",
      requestId: watchID,
    });
  }),
);
