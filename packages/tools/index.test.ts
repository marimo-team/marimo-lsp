import { NodeWorker } from "@effect/platform-node";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Exit, Layer } from "effect";
import { Worker } from "effect/workers";
import { expect, test } from "vite-plus/test";

const source = `import marimo
app = marimo.App()

with app.setup:
    import math

@app.cell
def _():
    x = math.pi

@app.cell
def _(x):
    y = x + 1
`;

test("preload and first use share one lazy worker", () => {
  let starts = 0;
  const layer = MarimoTools.layerWorker.pipe(
    Layer.updateService(Worker.WorkerPlatform, (platform) => ({
      spawn: (id) => {
        starts++;
        return platform.spawn(id);
      },
    })),
    Layer.provide(NodeWorker.layerPlatform),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const tools = yield* MarimoTools.Service;
      expect(starts).toBe(0);
      yield* Effect.all([tools.preload, tools.preload], { concurrency: "unbounded" });
      expect(starts).toBe(1);
      yield* tools.decode(source);
      expect(starts).toBe(1);
    }).pipe(Effect.provide(layer)),
  );
});

for (const [name, layer] of [
  ["in process", MarimoTools.layer],
  ["worker", Layer.provide(MarimoTools.layerWorker, NodeWorker.layerPlatform)],
] as const) {
  test(`${name} round-trips cells without IDs`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* MarimoTools.Service;
        const notebook = yield* tools.decode(source);
        expect(notebook.setup?.code).toBe("import math");
        expect(notebook.cells[0]).not.toHaveProperty("id");
        const saved = yield* tools.encode(notebook, { generatedWith: "1.2.3" });
        expect(saved).toContain('__generated_with = "1.2.3"');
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
          .encode(notebook, { generatedWith: "1.2.3" })
          .pipe(
            Effect.catchReason("MarimoTools.EncodeError", "UnsupportedAppOption", ({ name }) =>
              Effect.succeed(name),
            ),
          );
        expect(option).toBe("width");
      }).pipe(Effect.provide(layer)),
    ));

  test(`${name} requires unique IDs across setup and cells`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* MarimoTools.Service;
        const analyzer = yield* tools.makeAnalyzer;
        const setup = { id: "imports", code: "import math" };
        const reader = { id: "imports", code: "x = math.pi" };

        for (const input of [{ setup, cells: [reader] }, { cells: [setup, reader] }]) {
          const error = yield* Effect.flip(analyzer.update(input));
          expect(error).toBeInstanceOf(MarimoTools.DuplicateCellId);
          expect(error).toMatchObject({ id: "imports" });
        }

        const result = yield* analyzer.update({ setup, cells: [{ ...reader, id: "setup" }] });
        expect(result.setup.parents).toEqual(["imports"]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    ));

  test(`${name} updates importability when cells move`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* MarimoTools.Service;
        const analyzer = yield* tools.makeAnalyzer;
        const { cells } = yield* tools.decode(source);
        // @ts-expect-error Analysis requires IDs, even for decoded cells.
        const missingIds = yield* Effect.exit(analyzer.update({ cells }));
        expect(Exit.isFailure(missingIds)).toBe(true);

        const price = { id: "price", code: "def price(): return 10" };
        const total = { id: "total", code: "def total(x=price()): return x * 2" };
        const before = yield* analyzer.update({ cells: [price, total] });
        expect(before.total.parents).toEqual(["price"]);
        expect(before.total.diagnostics[0].kind).toBe("reusable-definition");

        const after = yield* analyzer.update({ cells: [total, price] });
        expect(after.total.parents).toEqual(["price"]);
        expect(after.total.diagnostics[0].kind).toBe("non-reusable-definition");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    ));
}
