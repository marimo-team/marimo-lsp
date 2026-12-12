import * as Vitest from "@effect/vitest";
import { Effect, Layer, Option, Result, Schema } from "effect";

import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as Storage from "../../src/platform/Storage.ts";
import * as FakeContext from "../fake/ExtensionContext.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const key = Storage.createStorageKey(
  "key",
  Schema.Struct({ value: Schema.Int }),
);

const layerWith = (
  workspaceEntries: ReadonlyArray<readonly [string, unknown]>,
) => {
  const contextLayer = Layer.effect(
    ExtensionContext.Service,
    Effect.gen(function* () {
      const context = FakeContext.make();
      yield* Effect.forEach(workspaceEntries, ([entryKey, value]) =>
        Effect.promise(() => context.workspaceState.update(entryKey, value)),
      );

      return ExtensionContext.Service.of(context);
    }),
  );

  return Storage.layer.pipe(Layer.provideMerge(contextLayer));
};

const it = EffectTest.make(layerWith([]));
const existingValueIt = EffectTest.make(layerWith([["key", { value: 2 }]]));
const badlyEncodedIt = EffectTest.make(layerWith([["key", "blah"]]));

it.effect(
  "should return Option.None when no entry",
  Effect.fn(function* () {
    const storage = yield* Storage.Service;
    const value = yield* storage.workspace.get(key);
    Vitest.assert(Option.isNone(value));
  }),
);

it.effect(
  "should fallback to default without updating storage",
  Effect.fn(function* () {
    const storage = yield* Storage.Service;
    const defaultValue = { value: 1 };

    const value = yield* storage.workspace.getWithDefault(key, defaultValue);
    Vitest.expect(value).toEqual(defaultValue);

    const context = yield* ExtensionContext.Service;
    Vitest.expect(context.globalState.keys()).toEqual([]);
    Vitest.expect(context.workspaceState.keys()).toEqual([]);
  }),
);

it.effect(
  "should encode value into the underlying store",
  Effect.fn(function* () {
    const storage = yield* Storage.Service;
    yield* storage.workspace.set(key, { value: 2 });

    const context = yield* ExtensionContext.Service;
    Vitest.expect(context.globalState.keys()).toEqual([]);
    Vitest.expect(context.workspaceState.get("key")).toEqual({ value: 2 });
  }),
);

existingValueIt.effect(
  "should replace existing value in the underlying store",
  Effect.fn(function* () {
    const storage = yield* Storage.Service;
    yield* storage.workspace.set(key, { value: 3 });

    const context = yield* ExtensionContext.Service;
    Vitest.expect(context.globalState.keys()).toEqual([]);
    Vitest.expect(context.workspaceState.get("key")).toEqual({ value: 3 });
  }),
);

badlyEncodedIt.effect(
  "should return DecodeError for a badly encoded value",
  Effect.fn(function* () {
    const storage = yield* Storage.Service;
    const result = yield* Effect.result(storage.workspace.get(key));

    Vitest.assert(Result.isFailure(result), "Expected to fail decoding");
    Vitest.assert(result.failure._tag === "Storage.DecodeError");
  }),
);
