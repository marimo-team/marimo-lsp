/**
 * Reads, writes, and analyzes marimo notebooks.
 * @module
 */
import { Context, Effect, Layer, type Scope } from "effect";
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc";
import { Worker, type WorkerError } from "effect/workers";

import { spawnWorker } from "#platform";

import * as Library from "./internal/Library.ts";
import {
  type Analysis,
  type AnalysisInput,
  DecodeError,
  DuplicateCellId,
  EncodeError,
  Notebook,
  Rpcs,
} from "./internal/Rpcs.ts";

export { type Analysis, type AnalysisInput, DecodeError, DuplicateCellId, EncodeError, Notebook };
export type { AnalysisCell } from "./internal/Rpcs.ts";

/** Tracks dependencies and diagnostics across edits to one notebook. */
export interface Analyzer {
  /**
   * Analyzes a complete notebook and returns results keyed by cell ID.
   *
   * Send the setup block, if present, and all current cells in file order.
   * Moving a cell can change which names are available to decorators and
   * default arguments. Omit deleted cells and keep the remaining IDs stable.
   *
   * Duplicate IDs fail the update. A syntax error appears in the affected
   * cell's diagnostics so you can still inspect the rest of the notebook.
   */
  readonly update: (
    input: AnalysisInput,
  ) => Effect.Effect<Analysis, DuplicateCellId | RpcClientError.RpcClientError>;
}

/** Operations available through `MarimoTools.Service`. */
export interface Interface {
  /**
   * Reads a notebook from Python source without executing it.
   *
   * An empty file or a header on its own opens with one empty cell.
   * Executable statements before `import marimo` cause a `DecodeError`.
   */
  readonly decode: (
    source: string,
  ) => Effect.Effect<Notebook, DecodeError | RpcClientError.RpcClientError>;

  /**
   * Writes a notebook to a Python source string.
   *
   * The writer infers cell parameters and return values from dependencies.
   * It can change formatting and omit unrecognized app options.
   */
  readonly encode: (
    notebook: Notebook,
  ) => Effect.Effect<string, EncodeError | RpcClientError.RpcClientError>;

  /**
   * Creates an analyzer for one notebook.
   *
   * Reuse it across edits to avoid parsing unchanged cells. Closing the
   * enclosing scope releases the notebook's cache.
   */
  readonly makeAnalyzer: Effect.Effect<Analyzer, never, Scope.Scope>;
}

/** Yield `MarimoTools.Service` to read, write, or analyze a notebook. */
export class Service extends Context.Service<Service, Interface>()("@marimo/MarimoTools") {}

const clientLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs, { spanPrefix: "MarimoTools" });

    // Keys only need to be unique within this client's library.
    let nextKey = 0;
    const makeAnalyzer = Effect.gen(function* () {
      const key = String(nextKey++);
      yield* Effect.addFinalizer(() =>
        client.ReleaseAnalysis(key).pipe(Effect.ignore({ log: true })),
      );
      return { update: (input: AnalysisInput) => client.Analyze({ ...input, key }) };
    }).pipe(Effect.withSpan("MarimoTools.makeAnalyzer"));

    return Service.of({
      decode: client.Decode,
      encode: client.Encode,
      makeAnalyzer,
    });
  }),
);

// The in-process client sends the same requests as a worker, without a message port.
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
 * Runs the bundled WebAssembly module on the calling thread.
 *
 * For large notebooks, use `layerWorker` to keep the UI responsive.
 */
export const layer: Layer.Layer<Service> = clientLayer.pipe(
  Layer.provide(Layer.effect(RpcClient.Protocol, makeLocalProtocol)),
);

/**
 * Runs the notebook service in a dedicated worker.
 *
 * Supply `NodeWorker.layerPlatform` or `BrowserWorker.layerPlatform`.
 * The package locates the worker script and WebAssembly module.
 */
export const layerWorker: Layer.Layer<Service, WorkerError.WorkerError, Worker.WorkerPlatform> =
  clientLayer.pipe(
    // Each analyzer must reach the same cache on every update.
    Layer.provide(RpcClient.layerProtocolWorker({ size: 1 })),
    Layer.provide(Worker.layerSpawner(spawnWorker)),
  );
