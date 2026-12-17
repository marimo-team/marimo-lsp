import { expect } from "@effect/vitest";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";

import * as NotebookSources from "../../src/binding/NotebookSources.ts";
import * as VsCode from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const it = EffectTest.make(VsCode.layer);

it.effect(
  "only visible marimo files get a title action and preload the notebook worker",
  Effect.fn(function* () {
    const code = yield* VsCode.Service;
    const preloaded = yield* Ref.make(false);
    const source = NotebookSources.layer.pipe(
      Layer.updateService(MarimoTools.Service, (tools) => ({
        ...tools,
        preload: Ref.set(preloaded, true),
      })),
      Layer.provide(MarimoTools.layer),
    );

    const show = Effect.fnUntraced(function* (file: string, text: string) {
      const document = VsCode.createTestTextDocument(file, "python", text);
      const editor = VsCode.createTestTextEditor(document);
      yield* code.setActiveTextEditor(Option.some(editor));
      yield* TestClock.adjust("1 second");
      return document.uri;
    });

    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(source);
        yield* show("/script.py", "import marimo");
        yield* show("/other.py", "import marimo as m\napp = other.App()");
        yield* show("/comment.py", "# import marimo as m\napp = m.App()");
        expect(yield* Ref.get(preloaded)).toBe(false);

        const app = yield* show("/app.py", "app = marimo.App()");
        expect(yield* Ref.get(preloaded)).toBe(true);
        const alias = yield* show(
          "/alias.py",
          "import marimo as m\napp = m .App()",
        );
        expect((yield* code.snapshot).executions.at(-1)?.args).toEqual([
          "marimo.notebookSources",
          [app, alias],
        ]);
      }),
    );

    expect((yield* code.snapshot).executions.at(-1)?.args).toEqual([
      "marimo.notebookSources",
      undefined,
    ]);
  }),
);
