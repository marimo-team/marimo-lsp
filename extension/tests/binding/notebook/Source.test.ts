import { expect } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";

import * as Source from "../../../src/binding/notebook/Source.ts";
import * as VsCode from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(VsCode.layer);

it.effect(
  "only visible marimo files get a title action",
  Effect.fn(function* () {
    const code = yield* VsCode.Service;

    const show = Effect.fnUntraced(function* (file: string, text: string) {
      const document = VsCode.createTestTextDocument(file, "python", text);
      const editor = VsCode.createTestTextEditor(document);
      yield* code.setActiveTextEditor(Option.some(editor));
      yield* TestClock.adjust("1 second");
      return document.uri.toString();
    });

    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(Source.layer);
        yield* show("/script.py", "import marimo");

        const app = yield* show("/app.py", "app = marimo.App()");
        expect((yield* code.snapshot).executions.at(-1)?.args).toEqual([
          "marimo.notebookSources",
          [app],
        ]);
      }),
    );

    expect((yield* code.snapshot).executions.at(-1)?.args).toEqual([
      "marimo.notebookSources",
      undefined,
    ]);
  }),
);
