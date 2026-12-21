/**
 * Provides compute backends for a notebook host.
 * @module
 */
import { Effect, Layer, Stream } from "effect";

import { layerInProcess, Rpcs, Unavailable } from "./Runtimes/Rpcs.ts";

const unavailable = () =>
  Effect.fail(new Unavailable({ message: "This host has no compute backend configured." }));

/** Rejects every command for applications that serve notebooks without compute. */
export const layerUnavailable = layerInProcess.pipe(
  Layer.provide(
    Rpcs.toLayer({
      Start: unavailable,
      Stop: unavailable,
      Run: unavailable,
      Execute: unavailable,
      Cancel: unavailable,
      Interrupt: unavailable,
      Reply: unavailable,
      Reports: () => Stream.empty,
    }),
  ),
);
