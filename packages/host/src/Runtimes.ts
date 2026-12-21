/**
 * Provides the runtime layers an application can supply to `Host.layer`.
 * @module
 */
import { Effect, Layer, Stream } from "effect";

import * as Runtimes from "./Runtimes/Protocol.ts";

export { fromMarimoServer, Unavailable } from "./Runtimes/MarimoServer/index.ts";

/**
 * Lets an application serve notebooks without a kernel.
 *
 * Permitted start requests produce a failed runtime. To deny start requests
 * entirely, omit `runtime.start` when registering the notebook.
 */
export const layerUnavailable = Layer.succeed(Runtimes.Service, {
  submit: () => Effect.void,
  reports: () =>
    Stream.make(
      Runtimes.Report.cases.Exited.make({
        message: "This host does not have a compute backend configured.",
      }),
    ),
});
