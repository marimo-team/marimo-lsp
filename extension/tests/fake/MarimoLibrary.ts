/** Use JSON as the notebook file so binding tests can inspect what VS Code saves. */
import { Effect, Layer, Schema } from "effect";
import { RpcTest } from "effect/rpc";

import * as MarimoLibrary from "../../src/wasm/MarimoLibrary.ts";

const json = Schema.fromJsonString(MarimoLibrary.Notebook);
const codecError = (cause: Schema.SchemaError) =>
  new MarimoLibrary.CodecError({ message: cause.message });

const handlers = MarimoLibrary.Rpcs.toLayer({
  Decode: (source) =>
    Schema.decodeEffect(json)(source).pipe(Effect.mapError(codecError)),
  Encode: (notebook) =>
    Schema.encodeEffect(json)(notebook).pipe(Effect.mapError(codecError)),
  // Binding tests use a single identifier per cell to track each revision.
  Analyze: ({ cells }) =>
    Effect.succeed(
      Object.fromEntries(
        cells.map(({ id, code }) => [
          id,
          { refs: [code], defs: [], diagnostics: [] },
        ]),
      ),
    ),
  ReleaseAnalysis: () => Effect.succeed(null),
});

export const layer = Layer.effect(
  MarimoLibrary.Service,
  RpcTest.makeClient(MarimoLibrary.Rpcs),
).pipe(Layer.provide(handlers));
