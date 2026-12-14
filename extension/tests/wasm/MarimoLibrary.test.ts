/** Exercise the installed RPC contract against the same offline bundle VS Code loads. */
import * as NodePath from "node:path";
import NodeProcess from "node:process";
import type * as WorkerThreads from "node:worker_threads";

import { NodeFileSystem } from "@effect/platform-node";
import * as Vitest from "@effect/vitest";
import { CellId } from "@marimo-team/host-protocol/Schemas";
import { Deferred, Effect, Fiber, FileSystem, Layer } from "effect";
import { RpcClientError } from "effect/rpc";

import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as MarimoLibrary from "../../src/wasm/MarimoLibrary.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const extensionDir = NodePath.resolve(import.meta.dirname, "../..");
const library = (dir: string) =>
  MarimoLibrary.layer.pipe(
    Layer.provide(
      Layer.succeed(ExtensionContext.Service, {
        ...ExtensionContextTest.make(),
        extensionUri: VsCodeTest.Uri.file(dir),
      }),
    ),
  );

EffectTest.layer(Layer.merge(library(extensionDir), NodeFileSystem.layer))(
  "bundled marimo",
  (it) => {
    it.effect(
      "opens and saves with bundled marimo and returns a typed parse error",
      Effect.fn(function* () {
        const client = yield* MarimoLibrary.Service;
        const fs = yield* FileSystem.FileSystem;
        const source = yield* fs.readFileString(
          NodePath.join(extensionDir, "tests/fixtures/notebooks/canonical.txt"),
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

    it.effect(
      "replaces dependency edges with diagnostics after an edit",
      Effect.fn(function* () {
        const client = yield* MarimoLibrary.Service;
        const key = "edits";
        const use = CellId.make("use");
        const definition = CellId.make("definition");
        const initial = yield* client.Analyze({
          key,
          cells: [
            { id: use, code: "_tmp = 's'\ny = x" },
            { id: definition, code: "_tmp = 10\nx = _tmp" },
          ],
        });
        Vitest.expect(initial[use]).toMatchObject({
          defs: ["y"],
          refs: ["x"],
          parents: [definition],
          diagnostics: [],
        });
        Vitest.expect(initial[definition].defs).toEqual(["x"]);
        Vitest.expect(initial[definition].local_name_ranges).toEqual([
          { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
          { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
        ]);
        const cells = ["x = 1", "x = 2", "z ="].map((code, i) => ({
          id: CellId.make(String(i)),
          code,
        }));
        const edited = yield* client.Analyze({ key, cells });
        Vitest.expect(edited[definition]).toBeUndefined();
        Vitest.expect(
          cells.map(({ id }) => edited[id].diagnostics.map((d) => d.kind)),
        ).toEqual([
          ["multiple-definitions"],
          ["multiple-definitions"],
          ["invalid-syntax"],
        ]);
        yield* client.ReleaseAnalysis(key);
      }),
      30_000,
    );

    it.effect(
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
  },
);

Vitest.it.live(
  "reuses the preloaded worker after cancellation and waits for exit at scope close",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<WorkerThreads.Worker>();
      let count = 0;

      const track = (worker: WorkerThreads.Worker) => {
        count++;
        Deferred.doneUnsafe(started, Effect.succeed(worker));
      };

      yield* Effect.acquireRelease(
        Effect.sync(() => NodeProcess.on("worker", track)),
        () => Effect.sync(() => NodeProcess.off("worker", track)),
      );

      const worker = yield* Effect.gen(function* () {
        const client = yield* MarimoLibrary.Service;
        Vitest.expect(count).toBe(0);

        yield* client.preload;
        const worker = yield* Deferred.await(started);
        const first = yield* client
          .Decode("")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(first);

        yield* client.Analyze({ key: "test", cells: [] });
        Vitest.expect(count).toBe(1);
        return worker;
      }).pipe(Effect.provide(library(extensionDir)));

      Vitest.expect(worker.threadId).toBe(-1);
    }),
  30_000,
);

EffectTest.make(NodeFileSystem.layer).live(
  "reports a missing Python bundle from the installed worker",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const worker = NodePath.join("dist", "pyodideWorker.js");

    yield* fs.makeDirectory(NodePath.join(dir, "dist"));
    yield* fs.copyFile(
      NodePath.join(extensionDir, worker),
      NodePath.join(dir, worker),
    );

    const error = yield* Effect.gen(function* () {
      const client = yield* MarimoLibrary.Service;
      return yield* Effect.flip(client.Decode(""));
    }).pipe(Effect.provide(library(dir)));

    Vitest.assert.instanceOf(error, RpcClientError.RpcClientError);
    Vitest.expect(String(error.reason.cause)).toContain(
      "Cannot find module '../bundled/wasm/pyodide.js'",
    );
  }),
);
