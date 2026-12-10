import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { IdGenerator } from "effect/ai/IdGenerator";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";

import * as OpenNotebooks from "./binding/notebook/OpenNotebooks.ts";
import { makeExtension } from "./Main.ts";
import * as Logger from "./platform/Logger.ts";
import * as OutputChannel from "./platform/OutputChannel.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";
import * as MarimoLibrary from "./wasm/MarimoLibrary.ts";

const notebookIds = Layer.effect(
  IdGenerator,
  Effect.map(SecureRandom.SecureRandom, (random) => ({
    generateId: random.uuidV4,
  })),
).pipe(Layer.provide(SecureRandom.layerWebCrypto));

export const { activate, deactivate } = makeExtension(
  Layer.mergeAll(
    PythonExtension.layer,
    MarimoLibrary.layer,
    OpenNotebooks.layer.pipe(
      Layer.provide([NodeServices.layer, FetchHttpClient.layer, notebookIds]),
    ),
  ).pipe(
    Layer.provide(Logger.layer),
    Layer.provide(OutputChannel.layer),
    // Initialize telemetry before the logger so it can receive error reports.
    Layer.provideMerge(Telemetry.layer),
    Layer.provideMerge(VsCode.layer),
  ),
  "All",
);
