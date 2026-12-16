import { expect } from "@effect/vitest";
import { Catalog } from "@marimo-team/host";
import * as MarimoTools from "@marimo-team/tools";
import { Context, Effect, Layer, Option, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";

import * as Host from "../../../src/binding/notebook/Host.ts";
import * as Source from "../../../src/binding/notebook/Source.ts";
import * as VsCode from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(VsCode.layer);

it.effect(
  "only visible marimo files get a title action and preload the notebook worker",
  Effect.fn(function* () {
    const code = yield* VsCode.Service;
    const preloaded = yield* Ref.make(false);
    const source = Source.layer.pipe(
      Layer.provideMerge(Host.layer),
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
        const catalog = Context.get(yield* Layer.build(source), Catalog.Client);
        const listings = catalog.Events({ kinds: ["notebook"] }).pipe(
          Stream.takeUntil((event) => event.event === "ready"),
          Stream.filter((event) => event.event === "notebook"),
          Stream.map((event) => event.data.notebook.id),
          Stream.runCollect,
        );
        yield* show("/script.py", "import marimo");
        yield* show("/other.py", "import marimo as m\napp = other.App()");
        yield* show("/comment.py", "# import marimo as m\napp = m.App()");
        expect(yield* Ref.get(preloaded)).toBe(false);
        expect(yield* listings).toEqual([]);

        const app = yield* show("/app.py", "app = marimo.App()");
        expect(yield* Ref.get(preloaded)).toBe(true);
        const alias = yield* show(
          "/alias.py",
          "import marimo as m\napp = m .App()",
        );
        expect(yield* listings).toEqual([app.toString(), alias.toString()]);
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
