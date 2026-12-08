import { Context, Effect, Layer, Option } from "effect";
import type * as vscode from "vscode";

import * as VsCode from "../platform/VsCode.ts";
import { DEFAULT_NOTEBOOK_FILE_ROOT } from "./NotebookFileRoot.ts";

export interface Interface {
  readonly uv: {
    readonly path: Effect.Effect<Option.Option<string>>;
    readonly enabled: Effect.Effect<boolean>;
  };
  readonly notebookFileRoot: (
    scope?: vscode.ConfigurationScope,
  ) => Effect.Effect<string>;
}

/**
 * Provides access to the extension configuration settings.
 */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Config",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* Effect.serviceOption(VsCode.Service);

    if (Option.isNone(code)) {
      yield* Effect.logWarning(
        "VsCode API is not available. Using default configuration values.",
      );
      return Service.of({
        uv: {
          path: Effect.succeed(Option.none<string>()),
          enabled: Effect.succeed(false),
        },
        notebookFileRoot: () => Effect.succeed(DEFAULT_NOTEBOOK_FILE_ROOT),
      });
    }

    const notebookFileRoot = Effect.fn("Config.notebookFileRoot")(function* (
      scope?: vscode.ConfigurationScope,
    ) {
      const config = yield* code.value.workspace.getConfiguration(
        "marimo",
        scope,
      );
      return (
        config.get<string>("notebookFileRoot") ?? DEFAULT_NOTEBOOK_FILE_ROOT
      );
    });

    // Getters, not plain properties: getConfiguration makes a snapshot of the
    // config, so read it again at each access to see a change.
    return Service.of({
      uv: {
        get path() {
          return Effect.map(
            code.value.workspace.getConfiguration("marimo.uv"),
            (config) =>
              Option.fromNullishOr(config.get<string>("path")).pipe(
                Option.filter((p) => p.length > 0),
              ),
          );
        },
        get enabled() {
          return Effect.map(
            code.value.workspace.getConfiguration("marimo"),
            (config) => !config.get("disableUvIntegration", false),
          );
        },
      },
      notebookFileRoot,
    });
  }),
);
