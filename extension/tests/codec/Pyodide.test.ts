/** Exercise the installed RPC contract against the same offline bundle VS Code loads. */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Vitest from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as NotebookCodec from "../../src/codec/NotebookCodec.ts";
import * as Pyodide from "../../src/codec/Pyodide.ts";
import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import { Uri } from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const extensionDir = NodePath.resolve(import.meta.dirname, "../..");
const it = EffectTest.make(
  Pyodide.layer.pipe(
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
    const codec = yield* NotebookCodec.Service;
    const source = yield* Effect.promise(() =>
      NodeFs.readFile(
        NodePath.join(extensionDir, "tests/fixtures/notebooks/canonical.txt"),
        "utf8",
      ),
    );
    const [notebook, empty] = yield* Effect.all(
      [codec.decode(source), codec.decode("")],
      { concurrency: 2 },
    );
    Vitest.expect(notebook.cells.map((cell) => cell.id)).toEqual([
      "Hbol",
      "MJUe",
      "vblA",
    ]);
    Vitest.expect(empty.cells.map((cell) => cell.code)).toEqual([""]);
    Vitest.expect(yield* codec.encode(notebook)).toBe(source);
    const error = yield* Effect.flip(codec.decode("import marimo\nprint(1)"));
    Vitest.expect(error).toBeInstanceOf(NotebookCodec.CodecError);
    Vitest.expect(error.message).toContain("marimo.App");
  }),
  30_000,
);
