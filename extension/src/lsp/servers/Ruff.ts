/**
 * Runs Ruff for marimo notebooks using the installed Ruff extension's settings.
 * @module
 */
import * as NodePath from "node:path";

import { Effect, FileSystem, Layer, Option, Stream } from "effect";
import { ChildProcess } from "effect/process";

import * as OpenNotebooks from "../../binding/notebook/OpenNotebooks.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as Environments from "../../python/Environments.ts";
import * as LanguageServer from "../client/LanguageServer.ts";
import * as Executable from "./Executable.ts";
import * as Settings from "./Ruff/Settings.ts";

/**
 * Follows the Ruff extension's executable search order. Only the environment
 * lookup depends on changes to the active Python interpreter.
 * @see https://github.com/astral-sh/ruff-vscode/blob/main/src/common/server.ts
 */
const observeExecutable = Effect.fnUntraced(function* (
  extensionPath: string,
  settings: Effect.Success<typeof Settings.read>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const path of settings.path) {
    if (yield* Effect.isSuccess(fs.access(path))) {
      return Stream.succeed(NodePath.resolve(path));
    }
  }

  const name = process.platform === "win32" ? "ruff.exe" : "ruff";
  const bundled = NodePath.join(extensionPath, "bundled", "libs", "bin", name);
  if (settings.importStrategy === "useBundled") {
    return Stream.succeed(bundled);
  }

  const python = yield* Environments.Service;
  const lookup = NodePath.join(
    extensionPath,
    "bundled",
    "tool",
    "find_ruff_binary_path.py",
  );
  const findRuff = Effect.fnUntraced(function* (
    environment: Environments.Environment | undefined,
    args: string[] = [],
  ) {
    const [major, minor] = environment?.version.split(".").map(Number) ?? [];
    if (environment && major === 3 && minor >= 8) {
      const command = environment.command;
      // Use Ruff's own lookup for both environment and user-installed scripts.
      const path = yield* Effect.gen(function* () {
        const child = yield* ChildProcess.make(
          command.executable,
          [...command.args, ...args, lookup],
          {
            cwd: settings.cwd,
            stderr: "ignore",
          },
        );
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

    return (yield* Executable.find(name, { searchPath: true })) ?? bundled;
  });

  const [configured, ...args] = settings.interpreter;
  if (configured) {
    const code = yield* VsCode.Service;
    const environment = yield* python.resolve(code.Uri.file(configured));
    if (Option.isSome(environment)) {
      return Stream.fromEffect(findRuff(environment.value, args));
    }
  }

  return python.selection(settings.root).pipe(
    Stream.map((selection) => Option.getOrUndefined(selection.environment)),
    Stream.changes,
    Stream.mapEffect((environment) => findRuff(environment)),
    Stream.changes,
  );
});

const run = Effect.fnUntraced(function* (extensionPath: string) {
  const code = yield* VsCode.Service;
  const config = yield* code.workspace.getConfiguration("ruff");
  if (config.get("enable") === false) {
    return;
  }

  const settings = yield* Settings.read;
  const binaries = yield* observeExecutable(extensionPath, settings);
  const start = (executable: string) =>
    LanguageServer.run({
      command: ChildProcess.make(executable, ["server"], {
        cwd: settings.cwd,
      }),
      initializationOptions: settings.initializationOptions,
    }).pipe(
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
 * Runs Ruff while at least one marimo notebook is open.
 *
 * Open notebooks share a session. Changes to Ruff settings, workspace folders,
 * or the selected executable replace it.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const notebooks = yield* OpenNotebooks.Service;
    const extension = yield* code.subscribeExtensionPath("charliermarsh.ruff");
    const activeExtension = extension.pipe(
      Stream.zipLatestWith(notebooks.changes, (path, documents) =>
        documents.length > 0 ? path : undefined,
      ),
      Stream.changes,
    );
    const changes = yield* code.workspace.subscribeConfigurationChanges;
    const folders = yield* code.workspace.subscribeWorkspaceFolderChanges;

    yield* changes.pipe(
      Stream.filter((event) => event.affectsConfiguration("ruff")),
      Stream.merge(folders),
      Stream.prepend([undefined]),
      Stream.zipLatestWith(activeExtension, (_, path) => path),
      Stream.switchMap((path) =>
        path ? Stream.fromEffectDrain(run(path)) : Stream.empty,
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }),
);
