import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type * as vscode from "vscode";

import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as FakeContext from "../fake/ExtensionContext.ts";

const activate = (extensionMode: vscode.ExtensionMode, packageJSON: unknown) =>
  Effect.provide(
    ExtensionContext.Service,
    ExtensionContext.layer({
      ...FakeContext.make(),
      extensionMode,
      extension: { packageJSON },
    }),
  );

it.effect("reads the version and mode of the activated extension", () =>
  Effect.gen(function* () {
    const production = yield* activate(1, {
      name: "example",
      version: "1.2.3",
    });
    expect(production.version).toEqual(Option.some("1.2.3"));
    expect(production.development).toBe(false);

    const development = yield* activate(2, { version: 123 });
    expect(development.version).toEqual(Option.none());
    expect(development.development).toBe(true);

    const test = yield* activate(3, {});
    expect(test.development).toBe(true);
  }),
);
