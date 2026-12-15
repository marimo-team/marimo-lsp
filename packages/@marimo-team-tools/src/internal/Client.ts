/**
 * Implements the notebook service over Effect RPC.
 * @module
 */
import { Context, Effect, Layer, type Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { RpcClient, type RpcClientError } from "effect/rpc";

import { type Analysis, type AnalysisCell, type CodecError, type Notebook, Rpcs } from "./Rpcs.ts";

/** Tracks dependencies and diagnostics across edits to one notebook. */
export interface Analyzer {
  /**
   * Analyzes the current notebook and returns results by cell ID.
   *
   * Pass all cells in editor order on every update. Keep each ID stable
   * when a cell moves or changes. Omit deleted cells to remove them.
   * Syntax errors appear in the affected cell's diagnostics.
   */
  readonly update: (
    cells: readonly AnalysisCell[],
  ) => Effect.Effect<Analysis, RpcClientError.RpcClientError>;
}

/** Operations available through `MarimoTools.Service`. */
export interface Interface {
  /**
   * Parses Python source without executing it or assigning cell IDs.
   *
   * A notebook with no cells opens with one empty cell. A script without
   * a marimo import becomes the notebook header.
   */
  readonly decode: (
    source: string,
  ) => Effect.Effect<Notebook, CodecError | RpcClientError.RpcClientError>;
  /**
   * Renders a notebook as Python source without writing to disk.
   *
   * The writer rebuilds cell arguments and return values from dependencies.
   * Formatting can change and unsupported app options can be omitted.
   */
  readonly encode: (
    notebook: Notebook,
  ) => Effect.Effect<string, CodecError | RpcClientError.RpcClientError>;
  /**
   * Creates an analyzer for one open notebook.
   *
   * Reuse it across edits. Closing the scope releases its cached analysis.
   *
   * @example
   * ```ts
   * import * as MarimoTools from "@marimo-team/tools";
   * import { Effect } from "effect";
   *
   * const program = Effect.gen(function* () {
   *   const tools = yield* MarimoTools.Service;
   *   const analyzer = yield* tools.makeAnalyzer();
   *   const id = MarimoTools.CellId.make("total");
   *   const results = yield* analyzer.update([{ id, code: "total = 1" }]);
   *   return results[id].defs;
   * });
   *
   * await Effect.runPromise(
   *   program.pipe(Effect.scoped, Effect.provide(MarimoTools.layer)),
   * );
   * ```
   */
  readonly makeAnalyzer: () => Effect.Effect<Analyzer, never, Scope.Scope>;
}

/** Yield `MarimoTools.Service` to read, write, or analyze a notebook. */
export class Service extends Context.Service<Service, Interface>()("@marimo/MarimoTools") {}

/** Builds the service using the supplied RPC protocol. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs, { spanPrefix: "MarimoTools" });
    const makeAnalyzer = Effect.fn("MarimoTools.makeAnalyzer")(function* () {
      // A notebook can reopen before its previous analyzer finishes closing.
      const key = SecureRandom.uuidV4Unsafe();
      yield* Effect.addFinalizer(() =>
        client.ReleaseAnalysis(key).pipe(Effect.ignore({ log: true })),
      );
      return {
        update: (cells: readonly AnalysisCell[]) => client.Analyze({ key, cells }),
      };
    });

    return Service.of({
      decode: client.Decode,
      encode: client.Encode,
      makeAnalyzer,
    });
  }),
);
