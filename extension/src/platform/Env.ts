import { Context, Effect, Layer, Scope } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as VsCodeInterop from "./VsCodeInterop.ts";

export interface Interface {
  readonly appName: string;
  readonly appHost: string;
  readonly machineId: string;
  readonly createTelemetryLogger: (
    sender: vscode.TelemetrySender,
    options?: vscode.TelemetryLoggerOptions,
  ) => Effect.Effect<vscode.TelemetryLogger, never, Scope.Scope>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Env",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const api = vscode.env;

    const createTelemetryLogger = Effect.fn("Env.createTelemetryLogger")(
      function* (
        sender: vscode.TelemetrySender,
        options?: vscode.TelemetryLoggerOptions,
      ) {
        return yield* VsCodeInterop.acquireDisposable(() =>
          api.createTelemetryLogger(sender, options),
        );
      },
    );

    return Service.of({
      appName: api.appName,
      appHost: api.appHost,
      machineId: api.machineId,
      createTelemetryLogger,
    });
  }),
);
