/**
 * Resolves the packaged worker and WebAssembly binary in Node.
 * @module
 */
import * as NodeFs from "node:fs/promises";
import * as WorkerThreads from "node:worker_threads";

export const spawnWorker = () =>
  new WorkerThreads.Worker(new URL("./worker-node.mjs", import.meta.url), {
    // Inheriting --inspect-brk from VS Code under F5 stalls notebook decoding.
    execArgv: [],
  });

export const wasmSource = () => NodeFs.readFile(new URL("./marimo_wasm_bg.wasm", import.meta.url));
