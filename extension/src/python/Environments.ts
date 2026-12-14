/**
 * Discovers Python runtimes and observes the environment selected for a resource.
 * @module
 */
import * as Python from "@vscode/python-environments";
import { Array, Context, Effect, Layer, Option, Stream } from "effect";
import type * as vscode from "vscode";

import * as Scoped from "../platform/VsCode/Scoped.ts";

/** Launches Python with the arguments required by its environment manager. */
export interface Command {
  readonly executable: string;
  readonly args: readonly string[];
}

/** A runnable Python environment with a stable, manager-qualified identity. */
export interface Environment {
  readonly id: string;
  readonly displayName: string;
  readonly displayPath: string;
  readonly description?: string;
  readonly version: string;
  readonly uri: vscode.Uri;
  readonly command: Command;
}

/** A file or folder that can have its own Python environment. */
export interface Project {
  readonly name: string;
  readonly uri: vscode.Uri;
  readonly description?: string;
}

/** The Python project's selection, independent of the notebook kernel picker. */
export interface Selection {
  readonly project: Option.Option<Project>;
  readonly environment: Option.Option<Environment>;
}

export interface Interface {
  /** Emits the known runtimes and subsequent discovery results. */
  readonly environments: Stream.Stream<readonly Environment[]>;
  /** Tracks both the project that owns a resource and its active environment. */
  readonly selection: (resource: vscode.Uri) => Stream.Stream<Selection>;
  /** Looks up a Python executable or environment directory. */
  readonly resolve: (
    uri: vscode.Uri,
  ) => Effect.Effect<Option.Option<Environment>>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/python/Environments",
) {}

function toEnvironment(
  value: Python.PythonEnvironment | undefined,
): Option.Option<Environment> {
  if (!value || value.error) {
    return Option.none();
  }

  return Option.some({
    // Managers can assign a fresh envId.id on every discovery pass. The same
    // environment must keep its VS Code controller and any running kernel.
    id: `${value.envId.managerId}:${value.environmentPath.toString()}`,
    displayName: value.displayName,
    displayPath: value.displayPath,
    description: value.description,
    version: value.version,
    uri: value.environmentPath,
    command: {
      executable: value.execInfo.run.executable,
      args: value.execInfo.run.args ?? [],
    },
  });
}

/**
 * Activates Python Environments on first use and shares that lookup across consumers.
 *
 * Only the API is cached. Discovery and project selections remain live.
 */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const getApi = yield* Effect.tryPromise(() =>
      Python.PythonEnvironments.api(),
    ).pipe(
      Effect.tapError(Effect.logWarning),
      Effect.orElseSucceed(() => undefined),
      Effect.cached,
    );

    const environments = Stream.unwrap(
      Effect.gen(function* () {
        const api = yield* getApi;
        if (!api) {
          return Stream.succeed([]);
        }
        const changes = yield* Scoped.subscribeEvent(
          api.onDidChangeEnvironments,
        );
        return changes.pipe(
          Stream.prepend([undefined]),
          Stream.filterMapEffect(() =>
            Effect.tryPromise(() => api.getEnvironments("all")).pipe(
              Effect.tapError(Effect.logWarning),
              Effect.result,
            ),
          ),
          Stream.map((values) => Array.getSomes(values.map(toEnvironment))),
          Stream.changes,
        );
      }),
    );

    const selection = (resource: vscode.Uri) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const api = yield* getApi;
          if (!api) {
            return Stream.succeed({
              project: Option.none(),
              environment: Option.none(),
            });
          }

          const readSelection = Effect.gen(function* () {
            const project = api.getPythonProject(resource);
            const active = yield* Effect.tryPromise(() =>
              api.getEnvironment(resource),
            ).pipe(Effect.orElseSucceed(() => undefined));
            return {
              project: project
                ? Option.some({
                    name: project.name,
                    uri: project.uri,
                    description: project.description,
                  })
                : Option.none(),
              environment: toEnvironment(active),
            };
          });

          // The first lookup can return a cached selection while discovery is running.
          // Subscribe first so the resolved environment cannot arrive between reads.
          const changes = yield* Scoped.subscribeEvent(
            api.onDidChangeEnvironment,
          );
          const projects = yield* Scoped.subscribeEvent(
            api.onDidChangePythonProjects,
          );
          return changes.pipe(
            Stream.merge(projects),
            Stream.prepend([undefined]),
            Stream.mapEffect(() => readSelection),
            Stream.changes,
          );
        }),
      );

    const resolve = Effect.fn("Environments.resolve")(function* (
      uri: vscode.Uri,
    ) {
      const api = yield* getApi;
      if (!api) {
        return Option.none();
      }
      return yield* Effect.tryPromise(() => api.resolveEnvironment(uri)).pipe(
        Effect.map(toEnvironment),
        Effect.orElseSucceed(Option.none),
      );
    });

    return Service.of({ environments, selection, resolve });
  }),
);
