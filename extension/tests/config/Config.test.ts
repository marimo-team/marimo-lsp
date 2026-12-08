import * as Vitest from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as Config from "../../src/config/Config.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const configLayer = Layer.empty.pipe(
  Layer.provideMerge(Config.layer),
  Layer.provide(VsCodeTest.layer),
);
const configIt = EffectTest.make(configLayer);

configIt.effect(
  "should build",
  Effect.fn(function* () {
    const api = yield* Config.Service;
    Vitest.expect(api).toBeDefined();
  }),
);
