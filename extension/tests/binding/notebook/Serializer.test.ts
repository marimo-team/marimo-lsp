import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import * as Vitest from "@effect/vitest";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Serializer from "../../../src/binding/notebook/Serializer.ts";
import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as VsCode from "../../../src/platform/VsCode.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const it = EffectTest.make(
  Serializer.layer.pipe(
    Layer.provide(MarimoTools.layer),
    Layer.provideMerge(VsCodeTest.layer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const token = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() {} }),
};

// Add a notebook under tests/fixtures/notebooks as a .txt file. The pinned
// marimo release supplies the expected output, so only the input belongs here.
it.live(
  "matches marimo's saved source for fixtures and tutorials",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const [{ serializer }] = yield* code.serializers;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(
      ChildProcess.make(
        "uv",
        ["run", "--frozen", "python", "-m", "tests.notebook_sessions"],
        {
          cwd: NodePath.dirname(TestEnvironment.extensionDir),
          stderr: "inherit",
        },
      ),
    );
    const sessions: Record<string, { source: string; saved: string }> =
      JSON.parse(output);
    yield* Effect.forEach(Object.entries(sessions), ([name, session]) =>
      Effect.promise(async () => {
        const data = await serializer.deserializeNotebook(
          new TextEncoder().encode(session.source),
          token,
        );
        const saved = await serializer.serializeNotebook(data, token);
        Vitest.expect(new TextDecoder().decode(saved), name).toBe(
          session.saved,
        );
      }),
    );
  }),
  { timeout: 30_000 },
);

it.live(
  "marks cells from each file load without saving the marker",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const [{ serializer, options }] = yield* code.serializers;
    Vitest.expect(options?.transientDocumentMetadata?.marimoLoadId).toBe(true);
    Vitest.expect(options?.transientCellMetadata?.marimoLoadId).toBe(true);
    const source =
      "import marimo\napp = marimo.App()\n\nwith app.setup(hide_code=True):\n    x = 1\n\n@app.cell\ndef setup(x):\n    x\n";
    const bytes = new TextEncoder().encode(source);
    yield* Effect.promise(async () => {
      const first = await serializer.deserializeNotebook(bytes, token);
      const second = await serializer.deserializeNotebook(bytes, token);
      Vitest.expect(second.metadata?.marimoLoadId).toEqual(
        Vitest.expect.any(Number),
      );
      Vitest.expect(second.metadata?.marimoLoadId).not.toBe(
        first.metadata?.marimoLoadId,
      );
      Vitest.expect(second.cells[0].metadata?.marimoLoadId).toBe(
        second.metadata?.marimoLoadId,
      );
      second.cells[0].value = "x = 2";
      const saved = await serializer.serializeNotebook(second, token);
      const reopened = await serializer.deserializeNotebook(saved, token);
      Vitest.expect(
        reopened.cells.map((cell) => [
          cell.metadata?.isSetup,
          cell.metadata?.name,
          cell.value,
        ]),
      ).toEqual([
        [true, "setup", "x = 2"],
        [undefined, "setup", "x"],
      ]);
      Vitest.expect(reopened.cells[0].metadata?.config.hide_code).toBe(true);
      Vitest.expect(new TextDecoder().decode(saved)).not.toContain(
        "marimoLoadId",
      );
    });
  }),
);

it.live(
  "saves new cells in order with marimo defaults and omits outputs",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const [registered] = yield* code.serializers;
    Vitest.expect(registered.notebookType).toBe(NOTEBOOK_TYPE);
    Vitest.expect(registered.options?.transientOutputs).toBe(true);
    const api = yield* VsCode.Service;
    const data = new api.NotebookData([
      new api.NotebookCellData(api.NotebookCellKind.Code, "x = 1", "python"),
      new api.NotebookCellData(api.NotebookCellKind.Code, "x", "python"),
    ]);
    data.cells[1].outputs = [
      new VsCodeTest.NotebookCellOutput([
        VsCodeTest.NotebookCellOutputItem.text("1"),
      ]),
    ];
    const saved = yield* Effect.promise(async () => {
      const result = await registered.serializer.serializeNotebook(data, token);
      return new TextDecoder().decode(result);
    });
    Vitest.expect(saved).toContain("def _():\n    x = 1");
    Vitest.expect(saved).toContain("def _(x):\n    x");
    Vitest.expect(saved).not.toContain("output");
  }),
);
