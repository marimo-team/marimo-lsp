/** Exercise the installed RPC contract against the same offline bundle VS Code loads. */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Vitest from "@effect/vitest";
import { Effect, Layer } from "effect";
import { RpcClientError } from "effect/rpc";

import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as MarimoLibrary from "../../src/wasm/MarimoLibrary.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import { Uri } from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const extensionDir = NodePath.resolve(import.meta.dirname, "../..");
const it = EffectTest.make(
  MarimoLibrary.layer.pipe(
    Layer.provide(
      Layer.succeed(ExtensionContext.Service, {
        ...ExtensionContextTest.make(),
        extensionUri: Uri.file(extensionDir),
      }),
    ),
  ),
);

it.live(
  "opens and saves with bundled marimo and returns a typed parse error",
  Effect.fn(function* () {
    const client = yield* MarimoLibrary.Service;
    const source = yield* Effect.promise(() =>
      NodeFs.readFile(
        NodePath.join(extensionDir, "tests/fixtures/notebooks/canonical.txt"),
        "utf8",
      ),
    );
    const [notebook, error] = yield* Effect.all(
      [
        client.Decode(source),
        Effect.flip(client.Decode("import marimo\nprint(1)")),
      ],
      { concurrency: 2 },
    );
    Vitest.expect(yield* client.Encode(notebook)).toBe(source);
    Vitest.expect(error).toBeInstanceOf(MarimoLibrary.CodecError);
    Vitest.expect(error.message).toBe("`marimo.App` definition expected.");
  }),
  30_000,
);

EffectTest.make(
  MarimoLibrary.layer.pipe(Layer.provide(ExtensionContextTest.layer)),
).live(
  "reports a missing bundle on the first call",
  Effect.fn(function* () {
    const client = yield* MarimoLibrary.Service;
    const error = yield* Effect.flip(client.Decode(""));
    Vitest.expect(error).toBeInstanceOf(RpcClientError.RpcClientError);
    Vitest.expect(error.message).toContain(
      "Cannot find module './bundled/wasm/pyodide.js'",
    );
  }),
);
