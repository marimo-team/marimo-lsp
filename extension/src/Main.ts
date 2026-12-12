/**
 * Assembles the services that open, run, and save marimo notebooks in VS Code.
 *
 * @module
 */
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, References, Result, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

import * as Controllers from "./binding/notebook/Controllers.ts";
import * as OpenNotebooks from "./binding/notebook/OpenNotebooks.ts";
import * as Renderer from "./binding/notebook/Renderer.ts";
import * as Serializer from "./binding/notebook/Serializer.ts";
import openAsMarimoNotebook from "./commands/openAsMarimoNotebook.ts";
import * as Logger from "./platform/Logger.ts";
import * as OutputChannel from "./platform/OutputChannel.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";
import * as MarimoLibrary from "./wasm/MarimoLibrary.ts";

const commands = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const telemetry = yield* Telemetry.Service;
    yield* code.commands.register(openAsMarimoNotebook);
    const commandResults = yield* code.commands.subscribeToCommands;
    yield* Stream.fromSubscription(commandResults).pipe(
      Stream.runForEach((result) =>
        Result.isFailure(result)
          ? telemetry.commandExecuted(result.failure, false)
          : telemetry.commandExecuted(result.success, true),
      ),
      Effect.forkScoped,
    );
  }),
);

const services = Layer.mergeAll(
  PythonExtension.layer,
  MarimoLibrary.layer,
  OpenNotebooks.layer.pipe(
    Layer.provide([NodeServices.layer, FetchHttpClient.layer]),
  ),
).pipe(
  Layer.provide(Logger.layer),
  Layer.provide(OutputChannel.layer),
  // Initialize telemetry before the logger so it can receive error reports.
  Layer.provideMerge(Telemetry.layer),
  Layer.provideMerge(VsCode.layer),
);

/** Registers commands, notebook serialization, controllers, and renderer messaging for one VS Code window. */
export const layer = Layer.mergeAll(
  commands,
  Serializer.layer,
  Controllers.layer,
  Renderer.layer.pipe(Layer.provide(FetchHttpClient.layer)),
).pipe(
  Layer.provide(services),
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "All")),
);
