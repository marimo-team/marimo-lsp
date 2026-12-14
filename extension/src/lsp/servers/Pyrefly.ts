/**
 * Uses the Pyrefly extension's executable and Python settings for marimo cells.
 * @module
 */
import { Effect, Schema } from "effect";

import * as TypeChecker from "./TypeChecker.ts";

const decodeLaunchSettings = Schema.decodeUnknownEffect(
  Schema.Struct({
    lspPath: Schema.String,
    pyreflyExecutable: Schema.Literals(["bundled", "from-environment"]),
    lspArguments: Schema.Array(Schema.String),
  }),
);

/** Starts Pyrefly unless the user has disabled `python.pyrefly.syncNotebooks`. */
export const layer = TypeChecker.layer({
  name: "pyrefly",
  extensionId: "meta.pyrefly",
  bundledDirectory: "bin",
  configurationSection: "python",
  isEnabled: (config) => config.get("pyrefly.syncNotebooks") !== false,
  getCommand: Effect.fnUntraced(function* (config) {
    const settings = yield* decodeLaunchSettings({
      lspPath: config.get("lspPath") ?? "",
      pyreflyExecutable: config.get("pyreflyExecutable") ?? "from-environment",
      lspArguments: config.get("lspArguments") ?? ["lsp"],
    });
    return {
      path: settings.lspPath,
      useBundled: settings.pyreflyExecutable === "bundled",
      searchPath: false,
      args: settings.lspArguments,
    };
  }),
  getServerSettings: (config, environment) => ({
    pyrefly: config.get("pyrefly"),
    analysis: config.get("analysis"),
    pythonPath: environment?.command.executable,
  }),
});
