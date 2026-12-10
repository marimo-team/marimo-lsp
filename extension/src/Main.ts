/**
 * Owns the Effect runtime and VS Code registrations for one extension activation.
 *
 * @module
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

import * as Controllers from "./binding/notebook/Controllers.ts";
import type * as OpenNotebooks from "./binding/notebook/OpenNotebooks.ts";
import * as Serializer from "./binding/notebook/Serializer.ts";
import openAsMarimoNotebook from "./commands/openAsMarimoNotebook.ts";
import * as ExtensionContext from "./platform/ExtensionContext.ts";
import * as VsCode from "./platform/VsCode.ts";
import type * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";
import type * as MarimoLibrary from "./wasm/MarimoLibrary.ts";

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

/**
 * Creates VS Code's activation and deactivation callbacks for the supplied services.
 *
 * Activation registers commands, the notebook serializer, and controllers for
 * known Python environments. Deactivation closes the runtime and releases
 * those registrations and open notebook sessions.
 */
export function makeExtension(
  services: Layer.Layer<
    | OpenNotebooks.Service
    | MarimoLibrary.Service
    | VsCode.Service
    | PythonExtension.Service
    | Telemetry.Service,
    never,
    ExtensionContext.Service
  >,
  minimumLogLevel: LogLevel.LogLevel,
): {
  readonly activate: (context: ExtensionContext.Interface) => Promise<void>;
  readonly deactivate: () => Promise<void>;
} {
  let disposeRuntime: (() => Promise<void>) | undefined;

  return {
    async activate(context) {
      if (disposeRuntime !== undefined) {
        throw new Error("Extension is already active");
      }
      const appLayer = Layer.provide(
        Layer.provide(
          Layer.mergeAll(commands, Serializer.layer, Controllers.layer),
          services,
        ),
        Layer.succeed(ExtensionContext.Service, context),
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(References.MinimumLogLevel, minimumLogLevel),
        ),
      );
      const runtime = ManagedRuntime.make(appLayer);
      disposeRuntime = runtime.dispose;
      try {
        await runtime.context();
      } catch (error) {
        disposeRuntime = undefined;
        await runtime.dispose();
        throw error;
      }
    },
    async deactivate() {
      const dispose = disposeRuntime;
      disposeRuntime = undefined;
      await dispose?.();
    },
  };
}
