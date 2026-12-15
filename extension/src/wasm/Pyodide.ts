/**
 * Provides the Node worker that owns the bundled Python interpreter.
 *
 * @module
 */
import * as NodePath from "node:path";
import * as WorkerThreads from "node:worker_threads";

import { NodeWorker } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { RpcClient } from "effect/rpc";

import * as ExtensionContext from "../platform/ExtensionContext.ts";

const worker = Layer.unwrap(
  Effect.gen(function* () {
    const { extensionUri } = yield* ExtensionContext.Service;
    const path = NodePath.join(extensionUri.fsPath, "dist", "pyodideWorker.js");

    // VS Code launches the extension host with --inspect-brk under F5.
    // Inheriting it leaves the worker waiting for a debugger before it can decode a notebook.
    return NodeWorker.layer(
      () => new WorkerThreads.Worker(path, { execArgv: [] }),
    );
  }),
);

// A single worker preserves the order of edits and cache releases.
export const layer = RpcClient.layerProtocolWorker({ size: 1 }).pipe(
  Layer.provide(worker),
);
