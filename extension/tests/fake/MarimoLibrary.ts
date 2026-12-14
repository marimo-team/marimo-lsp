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
  Analyze: () => Effect.succeed({}),
  ReleaseAnalysis: () => Effect.succeed(null),
});

export const layer = Layer.effect(
  MarimoLibrary.Service,
  RpcTest.makeClient(MarimoLibrary.Rpcs).pipe(
    Effect.map((client) =>
      MarimoLibrary.Service.of({ ...client, preload: Effect.void }),
    ),
  ),
).pipe(Layer.provide(handlers));
