/** Calls stateless functions in the bundled marimo library without starting a notebook session. */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Layer, Schema } from "effect";
import { Rpc, RpcClient, type RpcClientError, RpcGroup } from "effect/rpc";

import * as Pyodide from "./Pyodide.ts";

/** The same cell input that marimo accepts when a client edits a notebook. */
export const Cell = Schemas.CellInput;

/** Cells in file order, app config overrides, and the source before the marimo import. */
export const Notebook = Schema.Struct({
  cells: Schema.Array(Cell),
  app_config: Schemas.Document.fields.app_config,
  header: Schema.NullOr(Schema.String).annotateKey({ default: null }),
}).annotate({ identifier: "Notebook" });
export type Notebook = typeof Notebook.Type;

/** A failure to read or write a notebook with bundled marimo. */
export class CodecError extends Schema.TaggedError<
  CodecError,
  { readonly brand: unique symbol }
>("CodecError")("MarimoLibrary.CodecError", {
  message: Schema.String,
}) {}

/** Parse source with the cell IDs a marimo session assigns to the same file. */
export class Decode extends Rpc.make("Decode", {
  payload: Schema.String,
  success: Notebook,
  error: CodecError,
}) {}
/** Render the notebook as the Python source marimo would save. */
export class Encode extends Rpc.make("Encode", {
  payload: Notebook,
  success: Schema.String,
  error: CodecError,
}) {}
/** The Python generator reads this group to derive each call, result, and handler. */
export class Rpcs extends RpcGroup.make(Decode, Encode) {}

export type Interface = RpcClient.FromGroup<
  typeof Rpcs,
  RpcClientError.RpcClientError
>;

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/MarimoLibrary",
) {}

export const layer = Layer.effect(Service, RpcClient.make(Rpcs)).pipe(
  Layer.provide(Pyodide.layer),
);
