/**
 * @vitest-environment happy-dom
 */
import * as Vitest from "@effect/vitest";
import { FUNCTIONS_REGISTRY } from "@marimo-team/frontend/unstable_internal/core/functions/FunctionRegistry.ts";
import { Effect, Layer, Schema } from "effect";
import { vi } from "vite-plus/test";

import * as Widgets from "../../src/renderer/Widgets.ts";
import * as Renderer from "../fake/Renderer.ts";
import * as EffectTest from "../lib/EffectTest.ts";

// The function registry is real. Only stub the editor startup hooks.
vi.mock("../../src/renderer/marimo-frontend-untyped.js", async () => {
  const { atom } = await import("jotai");
  return {
    hasRunAnyCellAtom: atom(false),
    initializePlugins: vi.fn(),
    RuntimeState: { INSTANCE: { start: vi.fn(), stop: vi.fn() } },
  };
});

EffectTest.make(Renderer.layer).effect(
  "resolves an early function result and unsubscribes on close",
  Effect.fn(function* () {
    const { client, receive, reply } = yield* Renderer.Service;

    const watchId = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(Widgets.layer.pipe(Layer.provide(client)));
        const { id } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            tag: Schema.Literal("WatchWidgets"),
            id: Schema.String,
          }),
        )(yield* receive);
        const result = FUNCTIONS_REGISTRY.request({
          namespace: "table",
          functionName: "rows",
          args: {},
        });
        const call = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            tag: Schema.Literal("InvokeFunction"),
            id: Schema.String,
            payload: Schema.Struct({ functionCallId: Schema.String }),
          }),
        )(yield* receive);
        reply({
          _tag: "Chunk",
          requestId: id,
          values: [
            {
              _tag: "FunctionResult",
              functionCallId: call.payload.functionCallId,
              found: true,
              value: [1],
              status: { code: "ok" },
            },
          ],
        });
        reply({
          _tag: "Exit",
          requestId: call.id,
          exit: { _tag: "Success", value: null },
        });
        Vitest.expect(
          (yield* Effect.promise(() => result)).return_value,
        ).toEqual([1]);
        return id;
      }),
    );
    Vitest.expect(yield* receive).toMatchObject({
      _tag: "Interrupt",
      requestId: watchId,
    });
  }),
);
