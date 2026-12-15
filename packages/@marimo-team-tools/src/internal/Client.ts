/**
 * Implements the notebook service over Effect RPC.
 * @module
 */
import { Context, Effect, Layer, type Scope } from "effect";
import { RpcClient, type RpcClientError } from "effect/rpc";

import {
  type Analysis,
  type AnalysisInput,
  type DecodeError,
  type DuplicateCellId,
  type EncodeError,
  type Notebook,
  Rpcs,
} from "./Rpcs.ts";

/** Tracks dependencies and diagnostics across edits to one notebook. */
export interface Analyzer {
  /**
   * Analyzes the current notebook and returns results by cell ID.
   *
   * Pass the optional setup block and all cells in notebook order.
   * Decorators and default arguments run when a function is defined, so
   * moving a cell can affect which functions are importable.
   * Keep IDs unique across setup and cells, and stable across edits and moves.
   * Syntax errors appear in the affected cell's diagnostics.
   */
  readonly update: (
    input: AnalysisInput,
  ) => Effect.Effect<Analysis, DuplicateCellId | RpcClientError.RpcClientError>;
}

/** Operations available through `MarimoTools.Service`. */
export interface Interface {
  /**
   * Parses Python source without executing it or assigning cell IDs.
   *
   * An empty file or a header on its own opens with one empty cell.
   * Executable statements before `import marimo` cause a `DecodeError`.
   */
  readonly decode: (
    source: string,
  ) => Effect.Effect<Notebook, DecodeError | RpcClientError.RpcClientError>;
  /**
   * Renders a notebook as Python source without writing to disk.
   *
   * The writer rebuilds cell arguments and return values from dependencies.
   * It rejects executable code in the header. Formatting can change and
   * unsupported app options can be omitted.
   */
  readonly encode: (
    notebook: Notebook,
  ) => Effect.Effect<string, EncodeError | RpcClientError.RpcClientError>;
  /**
   * Creates an analyzer for one open notebook.
   *
   * Yield once per notebook and share the result across readers. The first
   * update creates a cache. Closing the scope releases that cache.
   */
  readonly makeAnalyzer: Effect.Effect<Analyzer, never, Scope.Scope>;
}

/** Yield `MarimoTools.Service` to read, write, or analyze a notebook. */
export class Service extends Context.Service<Service, Interface>()("@marimo/MarimoTools") {}

/** Builds the service using the supplied RPC protocol. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs, { spanPrefix: "MarimoTools" });
    // Each client has its own library. Reopening a notebook gets a fresh cache
    // even if its previous scope is still closing.
    let nextKey = 0;
    const makeAnalyzer = Effect.gen(function* () {
      const key = String(nextKey++);
      yield* Effect.addFinalizer(() =>
        client.ReleaseAnalysis(key).pipe(Effect.ignore({ log: true })),
      );
      return {
        update: (input: AnalysisInput) => client.Analyze({ ...input, key }),
      };
    }).pipe(Effect.withSpan("MarimoTools.makeAnalyzer"));

    return Service.of({
      decode: client.Decode,
      encode: client.Encode,
      makeAnalyzer,
    });
  }),
);
