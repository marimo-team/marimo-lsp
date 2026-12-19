/**
 * Connects to a local marimo host and follows its catalog and notebooks.
 * @module
 */
import type * as Protocol from "@marimo-team/host-protocol/Host";
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Cause, Effect, Exit, HashMap, RcMap, Scope, Stream } from "effect";
import type { HttpClient } from "effect/http";

import * as Events from "./internal/Events.ts";
import * as Http from "./internal/Http.ts";
import * as Notebook from "./Notebook.ts";

export { ConnectionError } from "./internal/Http.ts";

/** A connection to one host for the lifetime of the scope that called `connect`. */
export interface Handle {
  /** Emits the current catalog and subsequent updates. */
  readonly changes: Stream.Stream<Model, Http.ConnectionError>;
  /** Shares the notebook connection until the last caller's scope closes. */
  readonly attach: (
    id: typeof S.NotebookId.Type,
  ) => Effect.Effect<Notebook.Handle, Http.ConnectionError, Scope.Scope>;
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
 * Before calling `connect`, verify that the discovery file is private to the
 * current user and that the host process is still running.
 *
 * Each subscriber to `changes` receives the latest catalog. Subscribers share
 * one HTTP stream until the caller's scope closes. Slow subscribers may skip
 * intermediate snapshots.
 *
 * Use `yield* host.attach(id)` to follow a notebook in the current scope.
 * Attachments to the same ID share a connection until the last attachment
 * closes or the host scope ends. Each attachment waits for the first snapshot.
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

  const events = Events.follow((headers) =>
    client.Host.events({
      query: { kinds: "host,project,notebook" },
      headers,
      responseMode: "response-only",
    }).pipe(Effect.flatMap(Http.catalogEvents)),
  );

  const catalog = events.pipe(
    Stream.mapAccum(
      () => initial,
      (model, batch) => {
        const next = batch.reduce(update, model);
        return [next, [next]] as const;
      },
    ),
  );

  const changes = yield* share(catalog, "the host catalog").pipe(acquire);

  const lookup = Effect.fnUntraced(function* (
    id: typeof S.NotebookId.Type,
  ): Effect.fn.Return<Notebook.Handle, Http.ConnectionError, Scope.Scope> {
    const events = Events.follow((headers) =>
      client.Notebook.events({
        params: { notebookId: id },
        query: { kinds: "cell,document" },
        headers,
        responseMode: "response-only",
      }).pipe(Effect.flatMap(Http.notebookEvents)),
    );

    const models = Notebook.changes(events).pipe(
      // A failed stream can still replay its last snapshot to new readers.
      // Stop sharing it even if an earlier caller still holds a reference.
      Stream.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : RcMap.invalidate(notebooks, id),
      ),
    );

    const changes = yield* share(models, `notebook ${id}`);
    return { id, changes };
  });

  const notebooks = yield* RcMap.make({ lookup });

  const attach = Effect.fn("Host.attach")((id: typeof S.NotebookId.Type) =>
    acquire(RcMap.get(notebooks, id)),
  );

  return { changes, attach };
});

// Share the latest complete model. A slow reader may skip intermediate updates.
const share = Effect.fnUntraced(function* <A>(
  models: Stream.Stream<A, Http.ConnectionError>,
  name: string,
) {
  const changes = yield* models.pipe(
    Stream.changes,
    // Broadcast replays whole chunks. Keep only the latest snapshot.
    Stream.rechunk(1),
    Stream.broadcast({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  // Heartbeats alone must not keep the caller waiting forever.
  yield* Stream.runHead(changes).pipe(
    Effect.timeout("60 seconds"),
    Effect.catchTag(
      "TimeoutError",
      () =>
        new Http.ConnectionError({ message: `Timed out waiting for ${name}.` }),
    ),
  );

  return changes;
});

// Release a failed acquisition immediately, even if the caller catches the
// error and tries the same notebook again in the same scope.
const acquire = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  return yield* effect.pipe(
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
  );
});

const initial: Model = {
  operations: [],
  projects: HashMap.empty(),
  notebooks: HashMap.empty(),
};

function update(model: Model, event: Protocol.StreamEvent): Model {
  switch (event.event) {
    case "reset":
      return initial;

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
