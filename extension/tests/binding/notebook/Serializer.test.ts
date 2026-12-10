/** Check the VS Code save boundary for newly inserted cells and transient outputs. */
import * as Vitest from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as Serializer from "../../../src/binding/notebook/Serializer.ts";
import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as VsCode from "../../../src/platform/VsCode.ts";
import * as MarimoLibraryTest from "../../fake/MarimoLibrary.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(
  Serializer.layer.pipe(
    Layer.provide(MarimoLibraryTest.layer),
    Layer.provideMerge(VsCodeTest.layer),
  ),
);

it.effect(
  "marks cells from each file load without saving the marker",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const [{ serializer, options }] = yield* code.serializers;
    Vitest.expect(options?.transientDocumentMetadata?.marimoLoadId).toBe(true);
    Vitest.expect(options?.transientCellMetadata?.marimoLoadId).toBe(true);
    const source = {
      cells: [{ id: "a", code: "1" }],
      app_config: {},
      header: null,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(source));
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose() {} }),
    };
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
      const saved = await serializer.serializeNotebook(second, token);
      Vitest.expect(JSON.parse(new TextDecoder().decode(saved))).toEqual(
        source,
      );
    });
  }),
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
