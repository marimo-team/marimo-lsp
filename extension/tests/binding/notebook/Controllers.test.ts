import { expect } from "@effect/vitest";
import type * as py from "@vscode/python-extension";
import { Deferred, Effect, Layer, Queue, Stream } from "effect";

import * as Controllers from "../../../src/binding/notebook/Controllers.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as PythonExtension from "../../../src/python/PythonExtension.ts";
import * as Fake from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import { layer } from "../../lib/hostLayer.ts";

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(Layer.provideMerge([Fake.layer, layer])),
);

it.effect(
  "removing a controller cancels pending environment resolution without showing an error",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const environment: py.Environment = {
      id: "env",
      path: "/env",
      executable: { uri: undefined, bitness: undefined, sysPrefix: undefined },
      environment: undefined,
      version: undefined,
      tools: [],
    };
    const changes = yield* Queue.unbounded<py.EnvironmentsChangeEvent>();
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    let known = [environment];
    const python = PythonExtension.Service.of({
      debuggerPackagePath: Effect.succeed(undefined),
      knownEnvironments: Effect.sync(() => known),
      subscribeEnvironmentChanges: Effect.succeed(Stream.fromQueue(changes)),
      resolveEnvironment: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
    });
    yield* Layer.build(Controllers.layer).pipe(
      Effect.provideService(PythonExtension.Service, python),
    );

    const [controller] = yield* fake.controllers;
    const { notebook } = Fake.makeNotebookEditor("/test/notebook.py", {
      data: new Fake.NotebookData([
        new Fake.NotebookCellData(2, "1", "mo-python"),
      ]),
    });
    const done = controller.executeHandler(
      notebook.getCells(),
      notebook,
      controller,
    );
    yield* Deferred.await(started);
    known = [];
    yield* Queue.offer(changes, { type: "remove", env: environment });
    yield* Deferred.await(interrupted);
    yield* Effect.promise(() => Promise.resolve(done));
    expect((yield* fake.snapshot).errorMessages).toEqual([]);
  }),
);
