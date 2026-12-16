import * as EffectVitest from "@effect/vitest";
import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";
import * as Vitest from "vite-plus/test";

import * as Id from "../src/Id.ts";

const it = EffectVitest.makeMethods(Vitest.it);

it.effect("an ID preserves all 80 random bits, including leading zeros", () =>
  Effect.gen(function* () {
    const counting = SecureRandom.make((size) =>
      Uint8Array.from({ length: size }, (_, index) => index),
    );
    const id = yield* Id.make("proj").pipe(
      Effect.provideService(SecureRandom.SecureRandom, counting),
    );
    Vitest.expect(id).toBe("proj_000g40r40m30e209");

    const ones = SecureRandom.make((size) => new Uint8Array(size).fill(255));
    const max = yield* Id.make("proj").pipe(Effect.provideService(SecureRandom.SecureRandom, ones));
    Vitest.expect(max).toBe("proj_zzzzzzzzzzzzzzzz");
  }),
);
