/**
 * Calls bundled marimo without starting a notebook kernel.
 * @module
 */
import { Schemas } from "@marimo-team/host-protocol/experimental";
import { Context, Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcClientError, RpcGroup } from "effect/rpc";

import * as Pyodide from "./Pyodide.ts";

/** Cells in file order, app config overrides, and the source before the marimo import. */
export const Notebook = Schema.Struct({
  cells: Schema.Array(Schemas.CellInput),
  app_config: Schemas.Document.fields.app_config,
  header: Schema.NullOr(Schema.String).annotateKey({ default: null }),
}).annotate({ identifier: "Notebook" });

/** Identifies one revision of an open notebook and the cache shared across its edits. */
const AnalysisRequest = Schema.Struct({
  /** Reuse this key until the editor calls `ReleaseAnalysis`. */
  key: Schema.String,
  cells: Notebook.fields.cells,
}).annotate({ identifier: "AnalysisRequest" });

/** Describes a cell's dependencies, diagnostics and cell-local names. */
const CellAnalysis = Schema.Struct({
  ...Schemas.CellAnalysis.fields,
  /** The bundled analyzer always returns the IDs of direct dependencies. */
  parents: Schema.Array(Schemas.CellId),
  /** Definitions and references in source order, with zero-based UTF-16 columns. */
  local_name_ranges: Schema.Array(Schemas.Range),
}).annotate({ identifier: "CellAnalysis" });

/** Maps cell IDs to findings for the exact revision supplied to `Analyze`. */
export const Analysis = Schema.Record(Schemas.CellId, CellAnalysis);

/** A failure to read or write a notebook with bundled marimo. */
export class CodecError extends Schema.TaggedError<
  CodecError,
  { readonly brand: unique symbol }
>("CodecError")("MarimoLibrary.CodecError", {
  message: Schema.String,
}) {}

/** The Python generator reads this group to derive each call, result, and handler. */
export const Rpcs = RpcGroup.make(
  // Parse source with the cell IDs a marimo session assigns to the same file.
  Rpc.make("Decode", {
    payload: Schema.String,
    success: Notebook,
    error: CodecError,
  }),
  // Render the notebook as the Python source marimo would save.
  Rpc.make("Encode", {
    payload: Notebook,
    success: Schema.String,
    error: CodecError,
  }),
  // Return findings for every cell, including cells with incomplete Python.
  Rpc.make("Analyze", {
    payload: AnalysisRequest,
    success: Analysis,
  }),
  // Drop the notebook's cached graph and name ranges when its last reader leaves.
  Rpc.make("ReleaseAnalysis", {
    payload: Schema.String,
    success: Schema.Null,
  }),
);

export interface Interface extends RpcClient.FromGroup<
  typeof Rpcs,
  RpcClientError.RpcClientError
> {
  /** Starts the shared worker without waiting for Python to finish loading. */
  readonly preload: Effect.Effect<void, RpcClientError.RpcClientError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/MarimoLibrary",
) {}

const makeClient = Effect.gen(function* () {
  const protocol = yield* Layer.build(Pyodide.layer);

  return yield* RpcClient.make(Rpcs).pipe(Effect.provideContext(protocol));
});

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const context = yield* Effect.context<Effect.Services<typeof makeClient>>();

    // Defer the worker pool until the first call, then keep it for the activation.
    const client = yield* Effect.cached(
      makeClient.pipe(
        Effect.provideContext(context),
        Effect.mapError(
          ({ reason }) => new RpcClientError.RpcClientError({ reason }),
        ),
      ),
    );

    return Service.of({
      preload: Effect.asVoid(client),

      Decode: (...args) => Effect.flatMap(client, (rpc) => rpc.Decode(...args)),

      Encode: (...args) => Effect.flatMap(client, (rpc) => rpc.Encode(...args)),

      Analyze: (...args) =>
        Effect.flatMap(client, (rpc) => rpc.Analyze(...args)),

      ReleaseAnalysis: (...args) =>
        Effect.flatMap(client, (rpc) => rpc.ReleaseAnalysis(...args)),
    });
  }),
);
