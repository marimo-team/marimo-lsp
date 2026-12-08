/**
 * The contents VS Code needs to open and save a Python notebook. A cell is
 * the same input marimo accepts for an edit. The file also owns its header.
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, type Effect, Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

export const Cell = Schemas.CellInput;
export const Notebook = Schema.Struct({
  cells: Schema.Array(Cell),
  app_config: Schemas.Document.fields.app_config,
  header: Schema.NullOr(Schema.String),
});
export type Notebook = typeof Notebook.Type;

export class CodecError extends Schema.TaggedError<
  CodecError,
  { readonly brand: unique symbol }
>()("NotebookCodec.CodecError", {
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
export class Rpcs extends RpcGroup.make(Decode, Encode) {}

export interface Interface {
  readonly decode: (source: string) => Effect.Effect<Notebook, CodecError>;
  readonly encode: (notebook: Notebook) => Effect.Effect<string, CodecError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/NotebookCodec",
) {}
