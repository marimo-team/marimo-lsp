import { NodeWorker } from "@effect/platform-node";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Exit, Layer } from "effect";
import { expect, test } from "vite-plus/test";

const source = `import marimo
app = marimo.App()

@app.cell
def _():
    x = 1

@app.cell
def _(x):
    y = x + 1
`;

for (const [name, layer] of [
  ["in process", MarimoTools.layer],
  ["worker", Layer.provide(MarimoTools.layerWorker, NodeWorker.layerPlatform)],
] as const) {
  test(`${name} round-trips cells without IDs`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* MarimoTools.Service;
        const notebook = yield* tools.decode(source);
        expect(notebook.cells[0]).not.toHaveProperty("id");
        const saved = yield* tools.encode(notebook);
        expect(yield* tools.decode(saved)).toEqual(notebook);
      }).pipe(Effect.provide(layer)),
    ));

  test(`${name} preserves typed read and write failures across RPC`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* MarimoTools.Service;
        const error = yield* Effect.flip(
          tools.decode('import marimo\r\napp = marimo.App()\r\nprint("🍃")'),
        );
        expect(error).toBeInstanceOf(MarimoTools.DecodeError);
        expect(error.reason).toEqual({
          _tag: "UnsupportedStatement",
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 11 } },
        });
        const missing = yield* Effect.flip(tools.decode("import marimo"));
        expect(missing.reason).toEqual({ _tag: "MissingApp" });

        const notebook = { cells: [], header: null, app_config: { width: {} } };
        const option = yield* tools
          .encode(notebook)
          .pipe(
            Effect.catchReason("MarimoTools.EncodeError", "UnsupportedAppOption", ({ name }) =>
              Effect.succeed(name),
            ),
          );
        expect(option).toBe("width");
      }).pipe(Effect.provide(layer)),
    ));

  test(`${name} drops dependencies when a cell is deleted`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* MarimoTools.Service;
        const analyzer = yield* tools.makeAnalyzer;
        const { cells } = yield* tools.decode(source);
        // @ts-expect-error Analysis requires IDs, even for decoded cells.
        const missingIds = yield* Effect.exit(analyzer.update(cells));
        expect(Exit.isFailure(missingIds)).toBe(true);

        const x = MarimoTools.CellId.make("x");
        const y = MarimoTools.CellId.make("y");
        const reader = { ...cells[1], id: y };
        const before = yield* analyzer.update([{ ...cells[0], id: x }, reader]);
        expect(before[y].parents).toEqual([x]);
        const after = yield* analyzer.update([reader]);
        expect(after[y].parents).toEqual([]);
        expect(after[x]).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(layer)),
    ));
}
