/**
 * Reads Python environments discovered by the VS Code Python extension.
 *
 * @module
 */
import * as py from "@vscode/python-extension";
import { Context, Effect, Layer, Option, Queue, Scope, Stream } from "effect";

import * as VsCodeInterop from "../platform/VsCodeInterop.ts";

/** Discovers and resolves Python environments for notebook controllers. */
export interface Interface {
  /** Reads the environments discovered so far in the current workspace. */
  readonly knownEnvironments: Effect.Effect<ReadonlyArray<py.Environment>>;
  /**
   * Buffers discovery events as soon as the subscription is acquired.
   *
   * Subscribe before reading `knownEnvironments` to capture changes during
   * the initial read. Closing the scope removes the listener.
   */
  readonly subscribeEnvironmentChanges: Effect.Effect<
    Stream.Stream<py.EnvironmentsChangeEvent>,
    never,
    Scope.Scope
  >;
  /** Looks up environment details by path and returns `Option.none()` for an invalid environment. */
  readonly resolveEnvironment: (
    path: string | py.EnvironmentPath,
  ) => Effect.Effect<Option.Option<py.ResolvedEnvironment>>;
}

/** Provides access to Python environment discovery in the current workspace. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/PythonExtension",
) {}

/** Uses the Python extension installed in the current VS Code host. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const api = yield* Effect.promise(() => py.PythonExtension.api());

    const knownEnvironments = Effect.sync(() => api.environments.known);

    const subscribeEnvironmentChanges = Effect.gen(function* () {
      const queue = yield* Queue.unbounded<py.EnvironmentsChangeEvent>();
      yield* VsCodeInterop.acquireDisposable(() =>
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
