/**
 * Runs Ruff for marimo notebooks using the installed Ruff extension's settings.
 * @module
 */
import * as NodePath from "node:path";

import type * as py from "@vscode/python-extension";
import {
  Config,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import type * as vscode from "vscode";

import * as VsCode from "../../platform/VsCode.ts";
import * as PythonExtension from "../../python/PythonExtension.ts";
import * as LanguageServer from "../client/LanguageServer.ts";
import * as Settings from "./Ruff/Settings.ts";

/**
 * Follows the Ruff extension's executable search order. Only the environment
 * lookup depends on changes to the active Python interpreter.
 * @see https://github.com/astral-sh/ruff-vscode/blob/main/src/common/server.ts
 */
const observeExecutable = Effect.fnUntraced(function* (
  extension: vscode.Uri,
  settings: Effect.Success<typeof Settings.read>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const path of settings.path) {
    if (yield* Effect.isSuccess(fs.access(path))) {
      return Stream.succeed(NodePath.resolve(path));
    }
  }

  const name = process.platform === "win32" ? "ruff.exe" : "ruff";
  const bundled = NodePath.join(
    extension.fsPath,
    "bundled",
    "libs",
    "bin",
    name,
  );
  if (settings.importStrategy === "useBundled") {
    return Stream.succeed(bundled);
  }

  const python = yield* PythonExtension.Service;
  const lookup = NodePath.join(
    extension.fsPath,
    "bundled",
    "tool",
    "find_ruff_binary_path.py",
  );
  const findRuff = Effect.fnUntraced(function* (
    environment: py.ResolvedEnvironment | undefined,
    args: string[] = [],
  ) {
    const interpreter = environment?.executable.uri?.fsPath;
    const version = environment?.version;
    if (interpreter && version?.major === 3 && version.minor >= 8) {
      // Use Ruff's own lookup for both environment and user-installed scripts.
      const path = yield* Effect.gen(function* () {
        const child = yield* ChildProcess.make(interpreter, [...args, lookup], {
          cwd: settings.cwd,
          stderr: "ignore",
        });
        const output = yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.mkString,
        );
        return (yield* child.exitCode) === 0 ? output.trim() : undefined;
      }).pipe(
        Effect.scoped,
        Effect.orElseSucceed(() => undefined),
      );
      if (path) {
        return path;
      }
    }

    const searchPath = yield* Config.String("PATH").pipe(
      Effect.orElseSucceed(() => ""),
    );
    for (const directory of searchPath.split(NodePath.delimiter)) {
      if (!directory) {
        continue;
      }
      const candidate = NodePath.join(directory, name);
      const info = yield* fs
        .stat(candidate)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        info?.type === "File" &&
        (process.platform === "win32" || (info.mode & 0o111) !== 0)
      ) {
        return candidate;
      }
    }
    return bundled;
  });

  const [configured, ...args] = settings.interpreter;
  if (configured) {
    const environment = yield* python.resolveEnvironment(configured);
    if (Option.isSome(environment)) {
      return Stream.fromEffect(findRuff(environment.value, args));
    }
  }

  return python.observeActiveEnvironment(settings.root).pipe(
    Stream.mapEffect(python.resolveEnvironment),
    Stream.mapEffect((environment) =>
      findRuff(Option.getOrUndefined(environment)),
    ),
    Stream.changes,
  );
});

const run = Effect.gen(function* () {
  const code = yield* VsCode.Service;
  const extension = yield* code.getExtensionUri("charliermarsh.ruff");
  const config = yield* code.workspace.getConfiguration("ruff");
  if (!extension || config.get("enable") === false) {
    return;
  }

  const settings = yield* Settings.read;
  const binaries = yield* observeExecutable(extension, settings);
  const start = (executable: string) =>
    LanguageServer.run({
      command: ChildProcess.make(executable, ["server"], {
        cwd: settings.cwd,
      }),
      initializationOptions: settings.initializationOptions,
    }).pipe(
      Effect.retry({
        while: (error) => error instanceof LanguageServer.DisconnectedError,
        schedule: Schedule.exponential("1 second"),
        times: 3,
      }),
      Effect.ignore({
        log: "Error",
        message: "Ruff language server stopped",
      }),
    );
  yield* binaries.pipe(
    Stream.switchMap((executable) => Stream.fromEffectDrain(start(executable))),
    Stream.runDrain,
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
    const folders = yield* code.workspace.subscribeWorkspaceFolderChanges;

    yield* changes.pipe(
      Stream.filter((event) => event.affectsConfiguration("ruff")),
      Stream.merge(folders),
      Stream.prepend([undefined]),
      Stream.switchMap(() => Stream.fromEffectDrain(run)),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }),
);
