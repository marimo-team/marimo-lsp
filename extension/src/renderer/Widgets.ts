/**
 * Connects marimo's frontend registries to the widget stream for one webview.
 *
 * @module
 */
import { Effect, Layer, Stream } from "effect";

import * as Client from "./Client.ts";
import * as MarimoFrontend from "./MarimoFrontend.tsx";

/**
 * Applies the initial widget snapshot and subsequent updates in order.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const rpc = yield* Client.Service;
    const applyEvent = yield* MarimoFrontend.connectWidgets(rpc);

    yield* rpc.WatchWidgets().pipe(
      Stream.runForEach((event) =>
        applyEvent(event).pipe(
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
