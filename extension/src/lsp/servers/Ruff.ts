/**
 * Runs Ruff for marimo notebooks using the installed Ruff extension's settings.
 * @module
 */
import { Effect, Layer, Schedule } from "effect";
import { ChildProcess } from "effect/process";

import * as VsCode from "../../platform/VsCode.ts";
import * as LanguageServer from "../client/LanguageServer.ts";

/**
 * Starts Ruff in the background when its VS Code extension is enabled.
 *
 * Retry a lost connection up to three times. Startup failures, such as an
 * invalid executable path, are logged once and leave the extension running.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const extension = yield* code.getExtensionUri("charliermarsh.ruff");
    const config = yield* code.workspace.getConfiguration("ruff");
    if (!extension || config.get("enable") === false) {
      return;
    }

    const executable =
      config.get<string[]>("path")?.[0] ??
      code.Uri.joinPath(
        extension,
        "bundled",
        "libs",
        "bin",
        process.platform === "win32" ? "ruff.exe" : "ruff",
      ).fsPath;

    yield* LanguageServer.run({
      command: ChildProcess.make(executable, ["server"]),
      initializationOptions: {
        settings: {
          configuration: config.get("configuration"),
          configurationPreference: config.get("configurationPreference"),
          lineLength: config.get("lineLength"),
          exclude: config.get("exclude"),
          lint: config.get("lint"),
          format: config.get("format"),
          codeAction: config.get("codeAction"),
          fixAll: config.get("fixAll"),
          organizeImports: config.get("organizeImports"),
        },
      },
    }).pipe(
      Effect.retry({
        while: (error) => error instanceof LanguageServer.DisconnectedError,
        schedule: Schedule.exponential("1 second"),
        times: 3,
      }),
      Effect.ignore({ log: "Error", message: "Ruff language server stopped" }),
      Effect.forkScoped,
    );
  }),
);
