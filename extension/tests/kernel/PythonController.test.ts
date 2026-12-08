import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as Vitest from "@effect/vitest";
import { Context, Effect, Layer, Option, Ref, Stream } from "effect";

import * as NotebookControllers from "../../src/kernel/NotebookControllers.ts";
import * as Constants from "../../src/platform/Constants.ts";
import { getVenvPythonPath } from "../../src/python/getVenvPythonPath.ts";
import * as Uv from "../../src/python/Uv.ts";
import { MarimoNotebookCell } from "../../src/schemas/MarimoNotebookDocument.ts";
import * as NotebookRuntimeTest from "../fake/NotebookRuntime.ts";
import * as PythonExtensionTest from "../fake/PythonExtension.ts";
import * as TelemetryTest from "../fake/Telemetry.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

interface TestStateInterface {
  readonly tmpdir: string;
  /** Titles of the progress notifications that were started. */
  readonly progressTitles: Effect.Effect<ReadonlyArray<string>>;
  readonly recordProgress: (title: string) => Effect.Effect<void>;
}

class TestState extends Context.Service<TestState, TestStateInterface>()(
  "@test/PythonController/State",
) {}

const stateLayer = Layer.effect(
  TestState,
  Effect.gen(function* () {
    const tmpdir = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeFs.mkdtempDisposableSync(
          NodePath.join(NodeOs.tmpdir(), "marimo-lsp-"),
        ),
      ),
      (disposable) => Effect.sync(() => disposable.remove()),
    );
    const titles = yield* Ref.make<ReadonlyArray<string>>([]);
    return TestState.of({
      tmpdir: tmpdir.path,
      progressTitles: Ref.get(titles),
      recordProgress: (title) =>
        Ref.update(titles, (current) => [...current, title]),
    });
  }),
);

// Package installs run inside a progress notification. Record it and stop
// there, so a test never installs packages from the network.
const vscodeLayer = Layer.unwrap(
  TestState.pipe(
    Effect.map((state) =>
      VsCodeTest.layerWith(
        {},
        {
          window: {
            withProgress: (options) =>
              state
                .recordProgress(options.title)
                .pipe(Effect.andThen(Effect.die("unexpected install"))),
          },
        },
      ),
    ),
  ),
);

const layer = NotebookControllers.layer.pipe(
  Layer.provideMerge(Uv.layer),
  Layer.provideMerge(NotebookRuntimeTest.layerWith()),
  Layer.provideMerge(Constants.defaultLayer),
  Layer.provide(TelemetryTest.layer),
  Layer.provideMerge(vscodeLayer),
  Layer.provideMerge(PythonExtensionTest.layer),
  Layer.provideMerge(stateLayer),
);

/** Registers a fresh venv without marimo and returns its controller. */
const controllerForNewVenv = Effect.fn("controllerForNewVenv")(function* () {
  const uv = yield* Uv.Service;
  const python = yield* PythonExtensionTest.Service;
  const vscode = yield* VsCodeTest.Service;
  const state = yield* TestState;

  const venv = NodePath.join(state.tmpdir, ".venv");
  yield* uv.venv(venv, { python: "3.13", clear: true });
  const executable = getVenvPythonPath(venv);
  yield* python.addEnvironment(PythonExtensionTest.makeVenv(executable));

  const controller = yield* vscode.controllerChanges.pipe(
    Stream.map((all) =>
      all.find((candidate) => candidate.id === `marimo-${executable}`),
    ),
    Stream.filter((candidate) => candidate !== undefined),
    Stream.runHead,
  );
  return Option.getOrThrow(controller);
});

Vitest.describe("PythonController", () => {
  const it = EffectTest.make(layer);

  it.live(
    "does not install packages when the install prompt is cancelled",
    Effect.fn(function* () {
      const vscode = yield* VsCodeTest.Service;
      const state = yield* TestState;
      const { LanguageId } = yield* Constants.Service;
      const controller = yield* controllerForNewVenv();

      const editor = VsCodeTest.makeNotebookEditor("/test/notebook.py", {
        data: {
          cells: [
            {
              kind: 2,
              value: "x = 1",
              languageId: LanguageId.Python,
              metadata: MarimoNotebookCell.createMetadata({
                marimoRuntime: { stableId: "cell-1" },
              }),
            },
          ],
        },
      });

      // No queued answer: the fake dismisses the prompt, as Cancel does.
      yield* Effect.promise(async () => {
        await controller.executeHandler(
          editor.notebook.getCells(),
          editor.notebook,
          controller,
        );
      });

      const { errorMessages } = yield* vscode.snapshot;
      Vitest.expect(errorMessages).toEqual([
        Vitest.expect.stringContaining("Install with uv?"),
      ]);
      Vitest.expect(yield* state.progressTitles).toEqual([]);
    }),
    { timeout: 60_000 },
  );
});
