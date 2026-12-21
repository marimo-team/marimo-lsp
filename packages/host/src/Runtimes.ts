/**
 * Supplies the runtime backend required by `Host.layer`.
 * @module
 */
import { Effect, Layer, Stream } from "effect";

import * as Runtimes from "./Runtimes/Rpcs.ts";

const unavailableMessage = "This host does not have a compute backend configured.";

const rejectCommand = () => Effect.fail(new Runtimes.Unavailable({ message: unavailableMessage }));

/**
 * Lets an application serve notebooks without a kernel.
 *
 * Permitted start requests produce a failed runtime. To deny start requests
 * entirely, omit `runtime.start` when registering the notebook.
 */
export const layerUnavailable = Layer.provide(
  Runtimes.layerInProcess,
  Runtimes.Rpcs.toLayer({
    Start: rejectCommand,
    Stop: () => Effect.void,
    Run: rejectCommand,
    Execute: rejectCommand,
    Cancel: rejectCommand,
    Interrupt: rejectCommand,
    Reply: rejectCommand,
    Reports: () => Stream.make(Runtimes.Report.cases.Exited.make({ message: unavailableMessage })),
  }),
);
