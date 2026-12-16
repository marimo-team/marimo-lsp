/**
 * Connects every contributed command to its handler and reports command results.
 * @module
 */
import { Effect, Layer } from "effect";

import openAsMarimoNotebook from "../commands/openAsMarimoNotebook.ts";
import * as Protocol from "../commands/Protocol.ts";
import * as VsCode from "../platform/VsCode.ts";
import * as Telemetry from "../telemetry/Telemetry.ts";
import * as DebugCell from "./debug/DebugCell.ts";
import * as LanguageServers from "./LanguageServers.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const telemetry = yield* Telemetry.Service;
    const servers = yield* LanguageServers.Service;
    yield* code.commands.register(
      Protocol.Rpcs.of({
        "marimo.debugCell": yield* DebugCell.make,
        "marimo.openAsMarimoNotebook": openAsMarimoNotebook,
        "marimo.restartLanguageServers": () => servers.restart,
      }),
      telemetry.commandExecuted,
    );
  }),
);
