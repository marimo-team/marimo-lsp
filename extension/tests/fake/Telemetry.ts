import { Effect, Layer, Logger } from "effect";

import * as Telemetry from "../../src/telemetry/Telemetry.ts";

/** Telemetry that drops everything. */
export const layer = Layer.succeed(Telemetry.Service, {
  commandExecuted: () => Effect.void,
  uvMissing: () => Effect.void,
  uvInstallClicked: Effect.void,
  binaryResolved: () => Effect.void,
  errorLogger: Logger.make(() => undefined),
});
