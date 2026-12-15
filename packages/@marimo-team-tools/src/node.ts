/**
 * Resolves the packaged worker and WebAssembly binary in Node.
 * @module
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";
import * as WorkerThreads from "node:worker_threads";

export const spawnWorker = () =>
  new WorkerThreads.Worker(NodePath.join(__dirname, "worker-node.cjs"));

export const wasmSource = () => NodeFs.readFile(NodePath.join(__dirname, "marimo_wasm_bg.wasm"));
