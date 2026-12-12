import { expect } from "@effect/vitest";
import type * as py from "@vscode/python-extension";
import { Deferred, Effect, Layer, Option, Queue, Stream } from "effect";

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
    const release = yield* Deferred.make<void>();
    let known = [environment];
    const python = PythonExtension.Service.of({
      knownEnvironments: Effect.sync(() => known),
      subscribeEnvironmentChanges: Effect.succeed(Stream.fromQueue(changes)),
      resolveEnvironment: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(Option.none()),
        ),
    });
    yield* Layer.build(Controllers.layer).pipe(
      Effect.provideService(PythonExtension.Service, python),
    );

    const [controller] = yield* fake.controllers;
    const { notebook } = Fake.makeNotebookEditor("/test/notebook.py");
    const done = controller.executeHandler(
      notebook.getCells(),
      notebook,
      controller,
    );
    yield* Deferred.await(started);
    known = [];
    yield* Queue.offer(changes, { type: "remove", env: environment });
    yield* fake.controllerChanges.pipe(
      Stream.filter((controllers) => controllers.length === 0),
      Stream.runHead,
    );
    yield* Deferred.succeed(release, undefined);
    yield* Effect.promise(() => Promise.resolve(done));
    expect((yield* fake.snapshot).errorMessages).toEqual([]);
  }),
);
