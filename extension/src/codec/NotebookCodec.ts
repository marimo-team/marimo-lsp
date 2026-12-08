/** Converts between Python source and editable marimo notebooks. */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, type Effect, Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/** The same cell input that marimo accepts when a client edits a notebook. */
export const Cell = Schemas.CellInput;

/** Cells in file order, app config overrides, and the source before the marimo import. */
export const Notebook = Schema.Struct({
  cells: Schema.Array(Cell),
  app_config: Schemas.Document.fields.app_config,
  header: Schema.NullOr(Schema.String).annotateKey({ default: null }),
}).annotate({ identifier: "Notebook" });
export type Notebook = typeof Notebook.Type;

/** A failure to load marimo, convert a notebook, or decode the RPC response. */
export class CodecError extends Schema.TaggedError<
  CodecError,
  { readonly brand: unique symbol }
>("CodecError")("NotebookCodec.CodecError", {
  message: Schema.String,
}) {}

export class Decode extends Rpc.make("Decode", {
  payload: Schema.String,
  success: Notebook,
  error: CodecError,
}) {}
export class Encode extends Rpc.make("Encode", {
  payload: Notebook,
  success: Schema.String,
  error: CodecError,
}) {}
/** The two requests handled by the Python codec's `call` function. */
export class Rpcs extends RpcGroup.make(Decode, Encode) {}

export interface Interface {
  /** Parse source with the cell IDs a marimo session assigns to the same file. */
  readonly decode: (source: string) => Effect.Effect<Notebook, CodecError>;
  /** Render the notebook as Python source for the caller to save. */
  readonly encode: (notebook: Notebook) => Effect.Effect<string, CodecError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/NotebookCodec",
) {}
