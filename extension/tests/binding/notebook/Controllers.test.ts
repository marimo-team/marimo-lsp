import { expect } from "@effect/vitest";
import {
  Context,
  Effect,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";

import * as Controllers from "../../../src/binding/notebook/Controllers.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Environments from "../../../src/python/Environments.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(
    Layer.provideMerge([VsCodeTest.layer, TestEnvironment.layer]),
  ),
);

it.effect(
  "recommends the active environment without replacing the user's kernel",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const first = TestEnvironment.environment;
    const second = { ...first, id: "second" };
    const active = yield* SubscriptionRef.make(first);
    const known = yield* SubscriptionRef.make([first, second]);
    const services = yield* Layer.build(Controllers.layer).pipe(
      Effect.provideService(Environments.Service, {
        environments: SubscriptionRef.changes(known),
        selection: () =>
          SubscriptionRef.changes(active).pipe(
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
    yield* code.openNotebook(notebook);
    const [original, recommended] = yield* code.controllers.pipe(
      Effect.repeat({
        until: (items) =>
          items.length === 2 && items[0].preferred.has(notebook),
      }),
    );
    original.select(notebook, true);
    const selected = yield* controllers
      .resolveSelection(notebook)
      .pipe(Effect.eventually);
    yield* SubscriptionRef.set(active, second);
    yield* Effect.sync(() => recommended.preferred.has(notebook)).pipe(
      Effect.repeat({ until: Boolean }),
    );
    expect(original.preferred.has(notebook)).toBe(false);
    expect(selected.isCurrent()).toBe(true);

    yield* SubscriptionRef.set(known, [second]);
    yield* code.controllers.pipe(
      Effect.repeat({ until: (items) => items.length === 1 }),
    );
    expect(selected.isCurrent()).toBe(false);
  }),
);
