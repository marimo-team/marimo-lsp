/**
 * Provides services and executable paths for extension integration tests.
 * @module
 */
import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Kernel from "../../src/host/notebook/Kernel.ts";
import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import type * as Environments from "../../src/python/Environments.ts";
import * as MarimoLibrary from "../../src/wasm/MarimoLibrary.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import * as VsCodeTest from "../fake/VsCode.ts";

/** Absolute path to the extension directory in this checkout. */
export const extensionDir = NodePath.resolve(import.meta.dirname, "../..");

/** Python interpreter in the repository's virtual environment. */
export const pythonExecutable = NodePath.join(
  extensionDir,
  "..",
  ".venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);

export const python = { executable: pythonExecutable, args: [] };

export const environment: Environments.Environment = {
  id: "test",
  displayName: "Python",
  displayPath: pythonExecutable,
  version: "3.13",
  uri: VsCodeTest.Uri.file(pythonExecutable),
  command: python,
};

/**
 * Supplies Node services, an HTTP client, and a test extension context.
 *
 * Use this layer to test the launcher or kernel directly. Child processes
 * share a temporary directory for settings, caches, and state within each test.
 */
export const dependencies = Layer.mergeAll(
  FetchHttpClient.layer,
  Layer.succeed(ExtensionContext.Service, {
    ...ExtensionContextTest.make(),
    extensionUri: VsCodeTest.Uri.file(extensionDir),
  }),
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      return ChildProcessSpawner.make((command) =>
        spawner.spawn(
          ChildProcess.setEnv(command, {
            XDG_STATE_HOME: stateDir,
            XDG_CONFIG_HOME: stateDir,
            XDG_CACHE_HOME: stateDir,
            ...(process.platform === "win32" ? { USERPROFILE: stateDir } : {}),
          }),
        ),
      );
    }),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

/** Extends {@link dependencies} with the kernel and marimo library for notebook tests. */
export const layer = Layer.merge(Kernel.layer, MarimoLibrary.layer).pipe(
  Layer.provideMerge(dependencies),
);
