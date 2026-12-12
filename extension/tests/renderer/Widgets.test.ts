/**
 * @vitest-environment happy-dom
 */
import * as Vitest from "@effect/vitest";
import { Effect, Layer, Queue, Schema } from "effect";
import { vi } from "vite-plus/test";

import * as Client from "../../src/renderer/Client.ts";
import * as Widgets from "../../src/renderer/Widgets.ts";
import { EventEmitter } from "../fake/VsCodeValues.ts";

const stop = vi.hoisted(() => vi.fn());
const removeElementsByCell = vi.hoisted(() =>
  vi.fn<(cellId: string) => void>(),
);
vi.mock("../../src/renderer/marimo-frontend-untyped.js", async () => {
  const { atom } = await import("jotai");
  return {
    hasRunAnyCellAtom: atom(false),
    initializePlugins: vi.fn(),
    RuntimeState: { INSTANCE: { start: vi.fn(), stop } },
    UI_ELEMENT_REGISTRY: { removeElementsByCell },
    useTheme: vi.fn(),
    TooltipProvider: vi.fn(),
    OutputRenderer: vi.fn(),
  };
});

Vitest.it.effect(
  "applies widget events and cancels the subscription when the webview closes",
  Effect.fn(function* () {
    const outgoing = yield* Queue.unbounded<unknown>();
    const removed = yield* Queue.unbounded<string>();
    removeElementsByCell.mockImplementation((cellId) => {
      Queue.offerUnsafe(removed, cellId);
    });
    const replies = new EventEmitter<unknown>();
    const client = Client.layer({
      onDidReceiveMessage: replies.event,
      postMessage(frame) {
        Queue.offerUnsafe(outgoing, frame);
      },
    });

    const watchId = yield* Effect.scoped(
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
        Vitest.expect(yield* Queue.take(removed)).toBe(event.cellId);
        return id;
      }),
    );
    Vitest.expect(stop).toHaveBeenCalledOnce();
    Vitest.expect(yield* Queue.take(outgoing)).toMatchObject({
      _tag: "Interrupt",
      requestId: watchId,
    });
  }),
);
