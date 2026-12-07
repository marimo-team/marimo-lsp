/**
 * The extension's composition.
 *
 * The extension owns a marimo host and is also a client of it:
 *
 * - `host/` runs marimo's own host core in the Pyodide bundle (`Bridge`),
 *   serves it over loopback HTTP with a host record (`Server`, `Http`),
 *   and reaches it as a client (`Client`).
 * - `binding/` ties VS Code to it. VS Code owns the document and the file
 *   (`Serializer`, `Mirror`); the host owns runs, executions and outputs,
 *   which reach VS Code through the notebook stream (`Executions`);
 *   controllers ask the host to run (`Controllers`).
 *
 * Kernels run natively in the selected Python. A notebook with no runtime
 * is the normal resting state.
 */
import {
  Effect,
  Layer,
  type LogLevel,
  ManagedRuntime,
  References,
  Result,
  Stream,
} from "effect";

import * as Controllers from "./binding/Controllers.ts";
import * as Executions from "./binding/Executions.ts";
import * as Mirror from "./binding/Mirror.ts";
import * as Serializer from "./binding/Serializer.ts";
import openAsMarimoNotebook from "./commands/openAsMarimoNotebook.ts";
import restartKernel from "./commands/restartKernel.ts";
import * as Config from "./config/Config.ts";
import * as Bridge from "./host/Bridge.ts";
import * as Client from "./host/Client.ts";
import * as Server from "./host/Server.ts";
import * as Constants from "./platform/Constants.ts";
import * as ExtensionContext from "./platform/ExtensionContext.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as EnvironmentValidator from "./python/EnvironmentValidator.ts";
import type * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";

const commands = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const telemetry = yield* Telemetry.Service;
    yield* code.commands.register(openAsMarimoNotebook);
    yield* code.commands.register(restartKernel);
    const executed = yield* code.commands.subscribeToCommands;
    yield* Stream.fromSubscription(executed).pipe(
      Stream.runForEach((result) =>
        Result.isFailure(result)
          ? telemetry.commandExecuted(result.failure, false)
          : telemetry.commandExecuted(result.success, true),
      ),
      Effect.forkScoped,
    );
  }),
);

const activations = Layer.mergeAll(
  Serializer.layer,
  Executions.layer,
  commands,
);

const MainLive = activations.pipe(
  Layer.provideMerge(Controllers.layer),
  Layer.provideMerge(Mirror.layer),
  Layer.provideMerge(Client.layer),
  Layer.provideMerge(Server.layer),
  Layer.provideMerge(Bridge.layer),
  Layer.provide([EnvironmentValidator.layer, Config.layer, Constants.layer]),
);

export function makeExtension(
  layer: Layer.Layer<
    VsCode.Service | PythonExtension.Service | Telemetry.Service,
    never,
    ExtensionContext.Service
  >,
  minimumLogLevel: LogLevel.LogLevel,
): {
  readonly activate: (context: ExtensionContext.Interface) => Promise<void>;
  readonly deactivate: () => Promise<void>;
} {
  let closeActive: (() => Promise<void>) | undefined;

  return {
    async activate(context) {
      if (closeActive !== undefined) {
        throw new Error("Extension is already active");
      }
      const appLayer = Layer.provide(
        Layer.provide(MainLive, layer),
        Layer.succeed(ExtensionContext.Service, context),
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(References.MinimumLogLevel, minimumLogLevel),
        ),
      );
      const runtime = ManagedRuntime.make(appLayer);
      closeActive = runtime.dispose;
      try {
        await runtime.context();
      } catch (error) {
        closeActive = undefined;
        await runtime.dispose();
        throw error;
      }
    },
    async deactivate() {
      const close = closeActive;
      closeActive = undefined;
      await close?.();
    },
  };
}
