/** Exercise the installed RPC contract against the same offline bundle VS Code loads. */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Vitest from "@effect/vitest";
import { CellId } from "@marimo-team/host-protocol/Schemas";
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

it.live(
  "updates dependency edges and clears cycle diagnostics when a cell is corrected",
  Effect.fn(function* () {
    const client = yield* MarimoLibrary.Service;
    const first = CellId.make("first");
    const second = CellId.make("second");
    const key = "editor";
    const analyze = (code: string) =>
      client.Analyze({
        key,
        cells: [
          { id: first, code: "a = b" },
          { id: second, code },
        ],
      });
    const cycle = yield* analyze("b = a");
    for (const id of [first, second]) {
      Vitest.expect(cycle[id].diagnostics).toMatchObject([
        { kind: "cycle-dependencies" },
      ]);
    }
    const fixed = yield* analyze("b = 10");
    Vitest.expect(fixed[first]).toMatchObject({
      parents: [second],
      diagnostics: [],
    });
    Vitest.expect(fixed[second]).toMatchObject({
      parents: [],
      diagnostics: [],
    });
    yield* client.ReleaseAnalysis(key);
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
