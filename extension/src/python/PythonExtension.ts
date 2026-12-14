/**
 * Reads Python environments discovered by the VS Code Python extension.
 *
 * @module
 */
import * as py from "@vscode/python-extension";
import { Context, Data, Effect, Layer, Option, Scope, Stream } from "effect";

import * as Scoped from "../platform/VsCode/Scoped.ts";

/** Reports a failed debugger lookup in the Python extension. */
export class DebuggerError extends Data.TaggedError(
  "PythonExtension.DebuggerError",
)<{
  readonly message: string;
}> {}

/** Discovers and resolves Python environments for notebook controllers. */
export interface Interface {
  /** Returns the Python Debugger package directory when the extension is available. */
  readonly debuggerPackagePath: Effect.Effect<
    string | undefined,
    DebuggerError
  >;
  /** Reads the environments discovered so far in the current workspace. */
  readonly knownEnvironments: Effect.Effect<ReadonlyArray<py.Environment>>;
  /** Emits the active Python environment for a resource and subsequent selections. */
  readonly observeActiveEnvironment: (
    resource: py.Resource,
  ) => Stream.Stream<py.EnvironmentPath>;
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
  /** Returns `Option.none()` when the Python extension cannot resolve a path. */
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

    const debuggerPackagePath = Effect.tryPromise({
      try: () => api.debug.getDebuggerPackagePath(),
      catch: (cause) =>
        new DebuggerError({
          message: `Could not locate the Python Debugger package. ${String(cause)}`,
        }),
    });

    const knownEnvironments = Effect.sync(() => api.environments.known);

    const observeActiveEnvironment = (resource: py.Resource) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const changes = yield* Scoped.subscribeEvent(
            api.environments.onDidChangeActiveEnvironmentPath,
          );
          return changes.pipe(
            Stream.prepend([undefined]),
            Stream.map(() =>
              api.environments.getActiveEnvironmentPath(resource),
            ),
            Stream.changesWith((a, b) => a.id === b.id && a.path === b.path),
          );
        }),
      );

    const subscribeEnvironmentChanges = Scoped.subscribeEvent(
      api.environments.onDidChangeEnvironments,
    );

    const resolveEnvironment = Effect.fn("PythonExtension.resolveEnvironment")(
      function* (path: string | py.EnvironmentPath) {
        const environment = yield* Effect.tryPromise(() =>
          api.environments.resolveEnvironment(path),
        ).pipe(Effect.orElseSucceed(() => undefined));
        return Option.fromNullishOr(environment);
      },
    );

    return Service.of({
      debuggerPackagePath,
      knownEnvironments,
      observeActiveEnvironment,
      subscribeEnvironmentChanges,
      resolveEnvironment,
    });
  }),
);
