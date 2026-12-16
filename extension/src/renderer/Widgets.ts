/**
 * Connects marimo's frontend registries to the widget stream for one webview.
 *
 * @module
 */
import { Effect, FiberSet, Layer, Stream } from "effect";

import * as MarimoFrontend from "#marimo-frontend";

import * as Client from "./Client.ts";

/**
 * Applies the initial widget snapshot and subsequent updates in order.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const rpc = yield* Client.Service;
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const disconnect = MarimoFrontend.connectWidgets({
      sendFunctionRequest: (request) =>
        runPromise(rpc.InvokeFunction(request).pipe(Effect.as(null))),
      sendComponentValues: (request) =>
        runPromise(rpc.SetUIElementValues(request).pipe(Effect.as(null))),
      sendModelValue: (request) =>
        runPromise(rpc.SendModelValue(request).pipe(Effect.as(null))),
    });
    yield* Effect.addFinalizer(() => Effect.sync(disconnect));

    yield* rpc.WatchWidgets().pipe(
      Stream.runForEach((event) =>
        Effect.tryPromise(() => MarimoFrontend.applyWidgetEvent(event)).pipe(
          Effect.catch((error) =>
            Effect.logError("Could not apply widget event").pipe(
              Effect.annotateLogs({ error }),
            ),
          ),
        ),
      ),
      Effect.tapError((error) =>
        Effect.logError("Widget subscription failed").pipe(
          Effect.annotateLogs({ error }),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);
