/**
 * Connects marimo's frontend registries to the widget stream for one webview.
 *
 * @module
 */
import { Effect, FiberSet, Layer, Stream } from "effect";

import * as Client from "./Client.ts";
import * as Frontend from "./marimo-frontend.ts";

/**
 * Connects widget callbacks and applies incoming events in order.
 *
 * Initialize the registries first because the server can replay state as
 * soon as the subscription opens. Closing the layer interrupts outstanding
 * requests and stops the subscription.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const rpc = yield* Client.Service;
    // marimo's callbacks return promises that resolve to null on submission.
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const stop = Frontend.initialize({
      sendFunctionRequest: (request) =>
        runPromise(rpc.InvokeFunction(request).pipe(Effect.as(null))),
      sendComponentValues: (request) =>
        runPromise(rpc.SetUIElementValues(request).pipe(Effect.as(null))),
      sendModelValue: (request) =>
        runPromise(rpc.SendModelValue(request).pipe(Effect.as(null))),
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));

    yield* rpc.WatchWidgets().pipe(
      Stream.runForEach((event) =>
        Effect.tryPromise(() => Frontend.applyWidgetEvent(event)).pipe(
          Effect.catch((error) =>
            Effect.logError("Could not apply widget event", error),
          ),
        ),
      ),
      Effect.tapError((error) =>
        Effect.logError("Widget subscription failed", error),
      ),
      Effect.forkScoped,
    );
  }),
);
