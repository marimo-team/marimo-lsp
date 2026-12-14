/**
 * Assembles the services that open, run, and save marimo notebooks in VS Code.
 *
 * @module
 */
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, References, Result, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

import * as DebugCell from "./binding/debug/DebugCell.ts";
import * as Controllers from "./binding/notebook/Controllers.ts";
import * as GraphDiagnostics from "./binding/notebook/GraphDiagnostics.ts";
import * as OpenNotebooks from "./binding/notebook/OpenNotebooks.ts";
import * as Renderer from "./binding/notebook/Renderer.ts";
import * as Serializer from "./binding/notebook/Serializer.ts";
import * as Source from "./binding/notebook/Source.ts";
import openAsMarimoNotebook from "./commands/openAsMarimoNotebook.ts";
import * as Kernel from "./host/notebook/Kernel.ts";
import * as Notebook from "./lsp/documents/Notebook.ts";
import * as Pyrefly from "./lsp/servers/Pyrefly.ts";
import * as Ruff from "./lsp/servers/Ruff.ts";
import * as Ty from "./lsp/servers/Ty.ts";
import * as Debug from "./platform/Debug.ts";
import * as Logger from "./platform/Logger.ts";
import * as OutputChannel from "./platform/OutputChannel.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as Environments from "./python/Environments.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";
import * as MarimoLibrary from "./wasm/MarimoLibrary.ts";

const commands = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const telemetry = yield* Telemetry.Service;

    yield* code.commands.register(openAsMarimoNotebook);
    yield* code.commands.register(yield* DebugCell.make);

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

/** Registers commands, notebook services, and language features for one VS Code window. */
export const bindings = Layer.mergeAll(
  commands,
  GraphDiagnostics.layer,
  Serializer.layer,
  Source.layer,
  Renderer.layer,
  Ruff.layer.pipe(Layer.provide(Notebook.layer)),
  Layer.mergeAll(Ty.layer, Pyrefly.layer).pipe(
    Layer.provide(Notebook.layerForTypeCheckers),
  ),
).pipe(
  Layer.provide(Controllers.layer),
  Layer.provide(OpenNotebooks.layer),
  Layer.provide(MarimoLibrary.layer),
  Layer.provide(Kernel.layer),
  Layer.provide(NodeServices.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Logger.layer),
  Layer.provide(OutputChannel.layer),
);

/** Supplies the extension host integrations for one activation. */
export const layer = bindings.pipe(
  Layer.provide([Debug.layer, Environments.layer, Telemetry.layer]),
  Layer.provide(VsCode.layer),
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "All")),
);
