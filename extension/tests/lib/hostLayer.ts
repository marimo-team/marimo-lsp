/**
 * Runs the child process with the repository's Python and isolated marimo state.
 *
 * @module
 */
import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer } from "effect";
import { defaultIdGenerator, IdGenerator } from "effect/ai/IdGenerator";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import { Uri } from "../fake/VsCode.ts";

export const extensionDir = NodePath.resolve(import.meta.dirname, "../..");
export const pythonExecutable = NodePath.join(
  extensionDir,
  "..",
  ".venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);

export const layer = Layer.mergeAll(
  FetchHttpClient.layer,
  Layer.succeed(IdGenerator, defaultIdGenerator),
  Layer.effect(
    ExtensionContext.Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return {
        ...ExtensionContextTest.make(),
        extensionUri: Uri.file(extensionDir),
        globalStorageUri: Uri.file(yield* fs.makeTempDirectoryScoped()),
      };
    }),
  ),
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory =
        yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      return ChildProcessSpawner.make((command) =>
        spawner.spawn(
          ChildProcess.setEnv(command, {
            XDG_STATE_HOME: directory,
            XDG_CONFIG_HOME: directory,
            XDG_CACHE_HOME: directory,
            ...(process.platform === "win32" ? { USERPROFILE: directory } : {}),
          }),
        ),
      );
    }),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));
