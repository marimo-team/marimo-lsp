import { expect } from "@effect/vitest";
import { Context, Effect, Layer, Option, Queue, Stream } from "effect";

import * as Controllers from "../../../src/binding/notebook/Controllers.ts";
import * as Host from "../../../src/binding/notebook/Host.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Environments from "../../../src/python/Environments.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(
    Layer.provideMerge(Host.layerWithSessions),
    Layer.provideMerge([VsCodeTest.layer, TestEnvironment.layer]),
  ),
);

it.effect(
  "recommends the active environment without replacing the user's kernel",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const first = TestEnvironment.environment;
    const second = { ...first, id: "second" };
    const changes = yield* Queue.unbounded<Environments.Environment>();
    const services = yield* Layer.build(Controllers.layer).pipe(
      Effect.provideService(Environments.Service, {
        environments: Stream.succeed([first, second]),
        selection: () =>
          Stream.fromQueue(changes).pipe(
            Stream.prepend([first]),
            Stream.map((environment) => ({
              project: Option.none(),
              environment: Option.some(environment),
            })),
          ),
        resolve: () => Effect.succeed(Option.none()),
      }),
    );
    const controllers = Context.get(services, Controllers.Service);
    const notebook = VsCodeTest.createTestNotebookDocument("/test/notebook.py");
    const uri = notebook.uri.toString();
    yield* code.openNotebook(notebook);
    const [original, recommended] = yield* code.controllers.pipe(
      Effect.repeat({
        until: (items) => items.length === 2 && items[0].preferred.has(uri),
      }),
    );
    original.select(notebook, true);
    const selected = yield* controllers
      .resolveSelection(notebook)
      .pipe(Effect.eventually);
    yield* Queue.offer(changes, second);
    yield* Effect.sync(() => recommended.preferred.has(uri)).pipe(
      Effect.repeat({ until: Boolean }),
    );
    expect(original.preferred.has(uri)).toBe(false);
    expect(selected.isCurrent()).toBe(true);

    yield* code.closeNotebook(notebook);
    yield* code.openNotebook(
      VsCodeTest.createTestNotebookDocument(notebook.uri),
    );
    yield* Effect.sync(() => original.preferred.has(uri)).pipe(
      Effect.repeat({ until: Boolean }),
    );
    expect(recommended.preferred.has(uri)).toBe(false);
  }),
);
