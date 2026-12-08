/** Calls stateless functions in the bundled marimo library without starting a notebook session. */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Layer, Schema } from "effect";
import { Rpc, RpcClient, type RpcClientError, RpcGroup } from "effect/rpc";

import * as Pyodide from "./Pyodide.ts";

/** Cells in file order, app config overrides, and the source before the marimo import. */
export const Notebook = Schema.Struct({
  cells: Schema.Array(Schemas.CellInput),
  app_config: Schemas.Document.fields.app_config,
  header: Schema.NullOr(Schema.String).annotateKey({ default: null }),
}).annotate({ identifier: "Notebook" });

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
);

export class Service extends Context.Service<
  Service,
  RpcClient.FromGroup<typeof Rpcs, RpcClientError.RpcClientError>
>()("@marimo/MarimoLibrary") {}

export const layer = Layer.effect(Service, RpcClient.make(Rpcs)).pipe(
  Layer.provide(Pyodide.layer),
);
