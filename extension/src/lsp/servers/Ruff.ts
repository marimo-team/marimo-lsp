/**
 * Runs Ruff for marimo notebooks using the installed Ruff extension's settings.
 * @module
 */
import * as NodeOs from "node:os";

import { Config, Effect, FileSystem, Layer, Schedule, Stream } from "effect";
import { ChildProcess } from "effect/process";

import * as VsCode from "../../platform/VsCode.ts";
import * as LanguageServer from "../client/LanguageServer.ts";

const run = Effect.gen(function* () {
  const code = yield* VsCode.Service;
  const extension = yield* code.getExtensionUri("charliermarsh.ruff");
  const folders = yield* code.workspace.getWorkspaceFolders;
  const root = folders[0]?.uri;
  const config = yield* code.workspace.getConfiguration("ruff", root);
  if (!extension || config.get("enable") === false) {
    return;
  }

  // Ruff uses the first workspace folder for the server's executable.
  const expandPath = Effect.fnUntraced(function* (path: string) {
    let expanded = path
      .replaceAll("${userHome}", NodeOs.homedir())
      .replaceAll("${cwd}", process.cwd());
    if (root) {
      expanded = expanded.replaceAll("${workspaceFolder}", root.fsPath);
    }
    for (const folder of folders) {
      expanded = expanded.replaceAll(
        `\${workspaceFolder:${folder.name}}`,
        folder.uri.fsPath,
      );
    }
    for (const [variable, name] of expanded.matchAll(/\$\{env:([^}]+)\}/g)) {
      const value = yield* Config.String(name).pipe(
        Effect.orElseSucceed(() => ""),
      );
      expanded = expanded.replace(variable, value);
    }
    return expanded;
  });

  const fs = yield* FileSystem.FileSystem;
  let executable = code.Uri.joinPath(
    extension,
    "bundled",
    "libs",
    "bin",
    process.platform === "win32" ? "ruff.exe" : "ruff",
  ).fsPath;
  for (const path of config.get<string[]>("path") ?? []) {
    const candidate = yield* expandPath(path);
    if (yield* Effect.isSuccess(fs.access(candidate))) {
      executable = candidate;
      break;
    }
  }

  const configuration = config.get("configuration");

  yield* LanguageServer.run({
    command: ChildProcess.make(executable, ["server"]),
    initializationOptions: {
      settings: {
        configuration:
          typeof configuration === "string"
            ? yield* expandPath(configuration)
            : configuration,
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
  );
});

/**
 * Starts Ruff in the background and replaces the session when its settings change.
 *
 * A lost connection is retried up to three times. After a startup failure,
 * changing the settings starts a new attempt.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const changes = yield* code.workspace.subscribeConfigurationChanges;

    yield* changes.pipe(
      Stream.filter((event) => event.affectsConfiguration("ruff")),
      Stream.prepend([undefined]),
      Stream.switchMap(() => Stream.fromEffectDrain(run)),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }),
);
