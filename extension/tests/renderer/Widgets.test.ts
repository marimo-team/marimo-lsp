import * as Vitest from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { vi } from "vite-plus/test";

import * as MarimoFrontend from "#marimo-frontend";

import * as Widgets from "../../src/renderer/Widgets.ts";
import * as Renderer from "../fake/Renderer.ts";
import * as EffectTest from "../lib/EffectTest.ts";

vi.mock("#marimo-frontend", () => ({
  connectWidgets: vi.fn(),
  applyWidgetEvent: vi.fn(),
}));

EffectTest.make(Renderer.layer).effect(
  "delivers a function result before submission completes and unsubscribes on close",
  Effect.fn(function* () {
    const { client, receive, reply } = yield* Renderer.Service;

    const receiveRequest = Effect.flatMap(
      receive,
      Schema.decodeUnknownEffect(
        Schema.Struct({
          id: Schema.String,
          tag: Schema.String,
          payload: Schema.Unknown,
        }),
      ),
    );
    const delivered = Promise.withResolvers<unknown>();
    const disconnect = vi.fn();
    vi.mocked(MarimoFrontend.connectWidgets).mockReturnValue(disconnect);
    vi.mocked(MarimoFrontend.applyWidgetEvent).mockImplementation(
      async (event) => delivered.resolve(event),
    );

    const watchId = yield* Effect.gen(function* () {
      yield* Layer.build(Widgets.layer.pipe(Layer.provide(client)));
      const watch = yield* receiveRequest;
      Vitest.expect(watch.tag).toBe("WatchWidgets");
      const [[widgets]] = vi.mocked(MarimoFrontend.connectWidgets).mock.calls;
      const payload = {
        functionCallId: "call-1",
        namespace: "table",
        functionName: "rows",
        args: {},
      };
      const submission = widgets.sendFunctionRequest(payload);
      const call = yield* receiveRequest;
      Vitest.expect(call).toMatchObject({ tag: "InvokeFunction", payload });

      const result = {
        _tag: "FunctionResult",
        functionCallId: payload.functionCallId,
        found: true,
        value: [1],
        status: { code: "ok" },
      };
      reply({ _tag: "Chunk", requestId: watch.id, values: [result] });
      Vitest.expect(yield* Effect.promise(() => delivered.promise)).toEqual(
        result,
      );

      reply({
        _tag: "Exit",
        requestId: call.id,
        exit: { _tag: "Success", value: null },
      });
      Vitest.expect(yield* Effect.promise(() => submission)).toBeNull();
      return watch.id;
    }).pipe(Effect.scoped);
    Vitest.expect(disconnect).toHaveBeenCalledOnce();
    Vitest.expect(yield* receive).toMatchObject({
      _tag: "Interrupt",
      requestId: watchId,
    });
  }),
);
