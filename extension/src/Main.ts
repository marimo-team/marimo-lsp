/**
 * The extension's composition.
 *
 * This is the foundation the rebuild grows from: VS Code and the Python
 * extension, environment validation, configuration, and telemetry. Nothing
 * here talks to marimo yet.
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

import openAsMarimoNotebook from "./commands/openAsMarimoNotebook.ts";
import * as ExtensionContext from "./platform/ExtensionContext.ts";
import * as VsCode from "./platform/VsCode.ts";
import type * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";

const commands = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const telemetry = yield* Telemetry.Service;
    yield* code.commands.register(openAsMarimoNotebook);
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

const MainLive = commands;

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
