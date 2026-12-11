import * as py from "@vscode/python-extension";
import { Context, Effect, Layer, Option, Queue, Scope, Stream } from "effect";

import { acquireDisposable } from "../lib/acquireDisposable.ts";

/** Discovers and resolves Python environments for notebook controllers. */
export interface Interface {
  readonly knownEnvironments: Effect.Effect<ReadonlyArray<py.Environment>>;
  /** Acquires the listener before returning, buffering changes until consumed. */
  readonly subscribeEnvironmentChanges: Effect.Effect<
    Stream.Stream<py.EnvironmentsChangeEvent>,
    never,
    Scope.Scope
  >;
  readonly resolveEnvironment: (
    path: string | py.EnvironmentPath,
  ) => Effect.Effect<Option.Option<py.ResolvedEnvironment>>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/PythonExtension",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const api = yield* Effect.promise(() => py.PythonExtension.api());

    const knownEnvironments = Effect.sync(() => api.environments.known);

    const subscribeEnvironmentChanges = Effect.gen(function* () {
      const queue = yield* Queue.unbounded<py.EnvironmentsChangeEvent>();
      yield* acquireDisposable(() =>
        api.environments.onDidChangeEnvironments((event) => {
          Queue.offerUnsafe(queue, event);
        }),
      );
      return Stream.fromQueue(queue);
    });

    const resolveEnvironment = Effect.fn("PythonExtension.resolveEnvironment")(
      function* (path: string | py.EnvironmentPath) {
        return Option.fromNullishOr(
          yield* Effect.promise(() =>
            api.environments.resolveEnvironment(path),
          ),
        );
      },
    );

    return Service.of({
      knownEnvironments,
      subscribeEnvironmentChanges,
      resolveEnvironment,
    });
  }),
);
