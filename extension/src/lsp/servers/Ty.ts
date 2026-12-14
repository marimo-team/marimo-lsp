/**
 * Uses the ty extension's executable and workspace settings for marimo cells.
 * @module
 */
import { Effect, Schema } from "effect";

import * as TypeChecker from "./TypeChecker.ts";

const decodeLaunchSettings = Schema.decodeUnknownEffect(
  Schema.Struct({
    path: Schema.Array(Schema.String),
    interpreter: Schema.NullishOr(Schema.String),
    importStrategy: Schema.Literals(["fromEnvironment", "useBundled"]),
  }),
);

/** Starts ty with the active Python environment and the user's ty settings. */
export const layer = TypeChecker.layer({
  name: "ty",
  extensionId: "astral-sh.ty",
  bundledDirectory: "bundled/libs/bin",
  configurationSection: "ty",
  getCommand: Effect.fnUntraced(function* (config) {
    const settings = yield* decodeLaunchSettings({
      path: config.get("path") ?? [],
      interpreter: config.get("interpreter"),
      importStrategy: config.get("importStrategy") ?? "fromEnvironment",
    });
    const python = config.get("configuration.environment.python");
    return {
      path: settings.path[0],
      useBundled: settings.importStrategy === "useBundled",
      interpreter: settings.interpreter ?? undefined,
      fallbackEnvironment: typeof python === "string" ? python : ".venv",
      searchPath: true,
      args: ["server"],
    };
  }),
  getServerSettings: (config, environment) => ({
    configuration: config.get("configuration"),
    configurationFile: config.get("configurationFile"),
    diagnosticMode: config.get("diagnosticMode"),
    disableLanguageServices: config.get("disableLanguageServices"),
    showSyntaxErrors: config.get("showSyntaxErrors"),
    inlayHints: config.get("inlayHints"),
    completions: config.get("completions"),
    pythonExtension: {
      activeEnvironment: environment && {
        executable: { sysPrefix: environment.uri.fsPath },
      },
    },
  }),
});
