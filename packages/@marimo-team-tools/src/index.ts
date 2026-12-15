/**
 * Reads, writes, and analyzes marimo notebooks without running Python.
 * @module
 */
import { Effect, Layer } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Worker, type WorkerError } from "effect/workers";

import { spawnWorker } from "#platform";

import * as Client from "./internal/Client.ts";
import * as Library from "./internal/Library.ts";

export { type Analyzer, type Interface, Service } from "./internal/Client.ts";
export {
  type Analysis,
  type AnalysisCell,
  type AnalysisInput,
  DuplicateCellId,
  DecodeError,
  EncodeError,
  Notebook,
} from "./internal/Rpcs.ts";

// Use the same RPC schemas on both paths, even when no worker is involved.
const makeLocalProtocol = RpcClient.Protocol.make(
  Effect.fnUntraced(function* (write) {
    const handleRequest = yield* Library.makeHandler;
    return {
      supportsAck: false,
      supportsTransferables: false,
      codecFor: RpcSerialization.json.codecFor,
      send: (id, message) =>
        message._tag === "Request" ? write(id, handleRequest(message)) : Effect.void,
    };
  }),
);

/**
 * Provides the notebook service on the calling thread.
 *
 * The layer loads the bundled WebAssembly module. Large notebooks can
 * block the calling thread while they are parsed or analyzed.
 */
export const layer: Layer.Layer<Client.Service> = Client.layer.pipe(
  Layer.provide(Layer.effect(RpcClient.Protocol, makeLocalProtocol)),
);

/**
 * Provides the same service in a dedicated worker.
 *
 * Supply `NodeWorker.layerPlatform` or `BrowserWorker.layerPlatform`.
 * The package locates the worker script and WebAssembly module.
 */
export const layerWorker: Layer.Layer<
  Client.Service,
  WorkerError.WorkerError,
  Worker.WorkerPlatform
> = Client.layer.pipe(
  // Each analyzer must reach the same cache on every update.
  Layer.provide(RpcClient.layerProtocolWorker({ size: 1 })),
  Layer.provide(Worker.layerSpawner(spawnWorker)),
);
