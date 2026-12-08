/** Check the VS Code save boundary for newly inserted cells and transient outputs. */
import * as Vitest from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as Serializer from "../../src/binding/Serializer.ts";
import { NOTEBOOK_TYPE } from "../../src/constants.ts";
import * as VsCode from "../../src/platform/VsCode.ts";
import * as NotebookCodecTest from "../fake/NotebookCodec.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const it = EffectTest.make(
  Serializer.layer.pipe(
    Layer.provide(NotebookCodecTest.layer),
    Layer.provideMerge(VsCodeTest.layer),
  ),
);

it.effect(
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
      new api.NotebookCellOutput([api.NotebookCellOutputItem.text("1")]),
    ];
    const saved = yield* Effect.promise(async () => {
      const result = await registered.serializer.serializeNotebook(data, {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose() {} }),
      });
      return JSON.parse(new TextDecoder().decode(result ?? undefined));
    });
    Vitest.expect(saved).toEqual({
      cells: [
        { id: "new0", code: "x = 1" },
        { id: "new1", code: "x" },
      ],
      app_config: {},
      header: null,
    });
  }),
);
