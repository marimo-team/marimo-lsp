/**
 * Connects to a local marimo host and follows its catalog.
 * @module
 */
import type * as Protocol from "@marimo-team/host-protocol/Host";
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Effect, Exit, HashMap, Scope, type Stream } from "effect";
import type { HttpClient } from "effect/http";

import * as EventStream from "./internal/EventStream.ts";
import * as Http from "./internal/Http.ts";

export { ConnectionError } from "./internal/Http.ts";

/** A connection to one host for the lifetime of the scope that called `connect`. */
export interface Handle {
  /** Emits the current catalog and subsequent updates. */
  readonly changes: Stream.Stream<Model, Http.ConnectionError>;
}

/** A snapshot of the host catalog, with projects and notebooks keyed by ID. */
export interface Model {
  /** Operations the host supports. Check access on each project or notebook. */
  readonly operations: readonly string[];
  readonly projects: HashMap.HashMap<
    typeof S.ProjectId.Type,
    typeof S.Project.Type
  >;
  readonly notebooks: HashMap.HashMap<
    typeof S.NotebookId.Type,
    typeof S.Notebook.Type
  >;
}

/**
 * Connects to a discovered host and waits for its first complete catalog.
 *
 * Pass a record from local discovery. Each subscriber to `changes` receives
 * the latest catalog. Subscribers share one HTTP stream until the caller's
 * scope closes. Slow subscribers may skip intermediate snapshots.
 *
 * Reconnects resume from the last event received. Subscribers see the
 * previous catalog until replay completes. A host reset clears the catalog
 * immediately while the client waits for a fresh snapshot.
 *
 * `connect` fails if the first catalog takes longer than a minute. Later
 * failures that prevent recovery reach subscribers through `changes`.
 *
 * @example
 * Log the notebook count as the catalog changes.
 *
 * ```ts
 * import { Effect, HashMap, Stream } from "effect";
 * import { FetchHttpClient } from "effect/http";
 * import * as Host from "./Host.ts";
 *
 * const watch = Effect.gen(function* () {
 *   const host = yield* Host.connect(record);
 *   yield* Stream.runForEach(host.changes, (catalog) =>
 *     Effect.log(HashMap.size(catalog.notebooks)),
 *   );
 * }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer));
 * ```
 */
export const connect = Effect.fn("Host.connect")(function* (
  record: typeof S.HostRecord.Type,
): Effect.fn.Return<
  Handle,
  Http.ConnectionError,
  HttpClient.HttpClient | Scope.Scope
> {
  const client = yield* Http.make(record);

  const changes = yield* EventStream.follow({
    name: "the host catalog",
    initial: empty,
    update: updateModel,
    open: (headers) =>
      client.Host.events({
        query: { kinds: "host,project,notebook" },
        headers,
      }),
  }).pipe(acquire);

  return { changes };
});

// Release the request immediately if the caller catches a connection failure.
const acquire = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  return yield* effect.pipe(
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
  );
});

const empty: Model = {
  operations: [],
  projects: HashMap.empty(),
  notebooks: HashMap.empty(),
};

function updateModel(model: Model, event: Protocol.StreamEvent): Model {
  switch (event.event) {
    case "host":
      return { ...model, operations: event.data.host.operations };

    case "project": {
      const project = event.data.project;
      return {
        ...model,
        projects: HashMap.set(model.projects, project.id, project),
      };
    }

    case "project.removed":
      // Removing a project also withdraws its notebooks without individual events.
      return {
        ...model,
        projects: HashMap.remove(model.projects, event.data.id),
        notebooks: HashMap.filter(
          model.notebooks,
          (notebook) => notebook.project_id !== event.data.id,
        ),
      };

    case "notebook": {
      const notebook = event.data.notebook;
      return {
        ...model,
        notebooks: HashMap.set(model.notebooks, notebook.id, notebook),
      };
    }

    case "notebook.removed":
      return {
        ...model,
        notebooks: HashMap.remove(model.notebooks, event.data.id),
      };

    default:
      return model;
  }
}
