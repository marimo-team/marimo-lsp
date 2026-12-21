/**
 * Lists the host's projects, notebooks and runtimes.
 * @module
 *
 * Applications register projects and notebooks through `Host.Service`.
 * Each listed notebook also publishes its runtime here so clients can
 * follow its status without opening the notebook.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Protocol from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Array, Context, Effect, Equal, Layer, Option, Schema, Stream } from "effect";
import { Rpc, type RpcClient, RpcGroup, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Host from "./Host.ts";
import * as Id from "./Id.ts";
import { defaultOperations } from "./Notebook/Operations.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

/** Defines catalog queries and the runtime updates sent by notebooks. */
const Rpcs = RpcGroup.make(
  /**
   * Streams the catalog and subsequent changes.
   *
   * The initial snapshot lists projects before their notebooks and notebooks
   * before their runtimes. The `ready` event carries the snapshot's cursor.
   * A `reset` means the next snapshot replaces the client's catalog.
   */
  Rpc.make("Events", {
    payload: {
      /** The last event ID processed with the same filters. */
      cursor: Schema.optional(Schema.String),
      /** Omit for all records and removals. An empty list selects only `ready` and `reset`. */
      kinds: Schema.optional(Schema.Array(Experimental.Schemas.ObjectKind)),
    },
    success: Protocol.StreamEvent,
    error: Problems.InvalidRequestProblem,
    stream: true,
  }),

  /** Returns a project by ID. The host checks the project before creating a notebook. */
  Rpc.make("Project", {
    payload: { id: Schemas.ProjectId },
    success: Schemas.Project,
    error: Problems.NotFoundProblem,
  }),

  /** Returns a notebook's listing without loading its contents. */
  Rpc.make("Notebook", {
    payload: { id: Schemas.NotebookId },
    success: Schemas.Notebook,
    error: Problems.NotFoundProblem,
  }),

  /** Updates a listed notebook's runtime and removes any previous runtime with a different ID. */
  Rpc.make("PutRuntime", {
    payload: { runtime: Schemas.Runtime, requestId: Schema.optional(Schema.String) },
  }),
);

/**
 * Streams the catalog and looks up projects and notebooks by ID.
 *
 * The catalog includes runtime status. Use the notebook stream to read
 * cells and results.
 */
export class Client extends Context.Service<
  Client,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>>
>()("@marimo/host/Catalog/Client") {}

const hostId = "host";

// The ownership chain determines snapshot order.
const Hosts = Records.kind("host", Schemas.Host, { id: () => hostId });
const Projects = Records.kind("project", Schemas.Project, {
  id: (project) => project.id,
  owner: () => ({ kind: "host", id: hostId }),
});
const Notebooks = Records.kind("notebook", Schemas.Notebook, {
  id: (notebook) => notebook.id,
  owner: (notebook) => ({ kind: "project", id: notebook.project_id }),
});

const Runtimes = Records.kind("runtime", Schemas.Runtime, {
  id: (runtime) => runtime.id,
  owner: (runtime) => ({ kind: "notebook", id: runtime.notebook_id }),
});

/**
 * Builds the catalog client and the methods that maintain its listings.
 *
 * The default project keeps its ID across restarts with the same database.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Records.setup;
    const operations = ["notebook.create", ...defaultOperations];

    const readers = Readers.make<typeof Protocol.StreamEvent.Type>();
    const records = yield* Records.make("catalog", {
      events: Protocol.StreamEvent,
      publish: readers.publish,
    });

    yield* Effect.orDie(
      sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* records.get(Hosts, hostId);
          if (!Equal.equals(stored, Option.some({ operations }))) {
            yield* records.put(Hosts, { operations });
          }
          if ((yield* records.all(Projects)).length > 0) return;
          yield* records.put(Projects, {
            id: Schemas.ProjectId.make(yield* Id.make("proj")),
            name: "Notebooks",
            root: null,
            status: "indexed",
            message: null,
            operations: ["notebook.create"],
          });
        }),
      ),
    );

    const get = Effect.fn("Catalog.get")(function* <A extends { readonly id: string }>(
      kind: Records.Kind<A>,
      id: A["id"],
    ) {
      const record = yield* records.get(kind, id);
      if (Option.isNone(record)) {
        return yield* new Problems.NotFoundProblem({ detail: `No ${kind.name} with id ${id}.` });
      }
      return record.value;
    });

    const registerProject = Effect.fn("Host.registerProject")(
      function* (project: typeof Schemas.Project.Type) {
        const current = yield* records.get(Projects, project.id);
        if (!Equal.equals(current, Option.some(project))) yield* records.put(Projects, project);
      },
      sql.withTransaction,
      Effect.orDie,
    );

    const registerNotebook = Effect.fn("Catalog.registerNotebook")(
      function* (notebook: typeof Schemas.Notebook.Type, requestId?: string) {
        yield* get(Projects, notebook.project_id);
        const current = yield* records.get(Notebooks, notebook.id);
        if (Option.isSome(current) && current.value.project_id !== notebook.project_id) {
          return yield* new Problems.ConflictProblem({
            detail: `Notebook ${notebook.id} belongs to another project.`,
          });
        }
        if (Equal.equals(current, Option.some(notebook))) return undefined;
        return yield* records.put(Notebooks, notebook, requestId);
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", Effect.die),
    );

    // Publish the old runtime's removal and its replacement in one transaction.
    // Readers filtering on runtime also need the removal when a listing goes away.
    const setRuntime = Effect.fnUntraced(function* (update: {
      readonly notebookId: typeof Schemas.NotebookId.Type;
      readonly runtime?: typeof Schemas.Runtime.Type;
      readonly requestId?: string | undefined;
    }) {
      const { notebookId, runtime, requestId } = update;
      const listings = yield* records.all(Runtimes, { kind: Notebooks.name, id: notebookId });
      const maybePrevious = Array.head(listings);
      if (Option.isSome(maybePrevious)) {
        const previous = maybePrevious.value;
        if (Equal.equals(previous, runtime)) {
          return;
        }

        if (previous.id !== runtime?.id) yield* records.remove(Runtimes, previous.id, requestId);
      }

      if (runtime) yield* records.put(Runtimes, runtime, requestId);
    });

    const unregisterNotebook = Effect.fn("Catalog.unregisterNotebook")(
      function* (id: typeof Schemas.NotebookId.Type, requestId?: string) {
        yield* setRuntime({ notebookId: id, requestId });
        yield* records.remove(Notebooks, id, requestId);
      },
      sql.withTransaction,
      Effect.orDie,
    );

    const unregisterProject = Effect.fn("Catalog.unregisterProject")(
      function* (id: typeof Schemas.ProjectId.Type) {
        // Project removal already withdraws its notebooks in one event.
        const notebooks = yield* records.all(Notebooks, { kind: Projects.name, id });
        for (const notebook of notebooks) yield* setRuntime({ notebookId: notebook.id });

        yield* records.remove(Projects, id);
      },
      sql.withTransaction,
      Effect.orDie,
    );

    const handlers = yield* Rpcs.toHandlers({
      Events: (payload) => {
        if (payload.cursor === "") {
          return Stream.fail(
            new Problems.InvalidRequestProblem({ detail: "The cursor cannot be empty." }),
          );
        }
        const filters = { kinds: payload.kinds };
        return readers.follow(records.stream, filters, records.open(payload.cursor, filters));
      },
      Project: (payload) => get(Projects, payload.id),
      Notebook: (payload) => get(Notebooks, payload.id),
      PutRuntime: Effect.fnUntraced(
        function* ({ runtime, requestId }) {
          const maybeNotebook = yield* records.get(Notebooks, runtime.notebook_id);
          if (Option.isNone(maybeNotebook)) {
            return;
          }

          yield* setRuntime({ notebookId: runtime.notebook_id, runtime, requestId });
        },
        sql.withTransaction,
        Effect.orDie,
      ),
    });
    const client = yield* RpcTest.makeClient(Rpcs, {
      spanPrefix: "Catalog",
      disableFatalDefects: true,
    }).pipe(Effect.provideContext(handlers));
    const host = Host.Service.of({
      registerProject,
      unregisterProject,
      registerNotebook,
      unregisterNotebook,
    });
    return Context.make(Client, client).pipe(Context.add(Host.Service, host));
  }),
);
