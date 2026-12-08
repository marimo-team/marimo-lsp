/** Use JSON as the notebook file so binding tests can inspect what VS Code saves. */
import { Effect, Layer, Schema } from "effect";

import * as NotebookCodec from "../../src/codec/NotebookCodec.ts";

const json = Schema.fromJsonString(NotebookCodec.Notebook);
const codecError = (cause: Schema.SchemaError) =>
  new NotebookCodec.CodecError({ message: cause.message });

export const layer = Layer.succeed(NotebookCodec.Service, {
  decode: (source) =>
    Schema.decodeEffect(json)(source).pipe(Effect.mapError(codecError)),
  encode: (notebook) =>
    Schema.encodeEffect(json)(notebook).pipe(Effect.mapError(codecError)),
});
