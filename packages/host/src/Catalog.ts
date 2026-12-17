/**
 * Lists the projects and notebooks available on a host.
 * @module
 *
 * Clients query the catalog through RPCs. Only the embedding host can
 * register and unregister listings through Host.Service.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Protocol from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Equal, Layer, Option, Schema, Stream } from "effect";
import { Rpc, type RpcClient, RpcGroup, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Host from "./Host.ts";
import * as Id from "./Id.ts";
import { defaultOperations } from "./Notebook/Operations.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

/** Defines the read-only catalog RPCs. */
export const Rpcs = RpcGroup.make(
  // events
  /**
   * Streams the catalog and subsequent changes.
   *
   * The initial snapshot lists each project before its notebooks. The
   * `ready` event marks the end of the snapshot and carries its cursor.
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
);

/**
 * Lists projects and notebooks and looks them up by ID.
 *
 * The catalog lists notebook IDs and names. Use the notebook's own event
 * stream to read its cells.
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

/**
 * Provides the handlers for {@link Rpcs} to an RPC server.
 *
 * The host creates a default project named `Notebooks` when the database has
 * no projects. The project ID survives restarts with the same database.
 */
export const layerRpcHandlers = Layer.effectContext(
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

    const unregisterProject = Effect.fn("Host.unregisterProject")(function* (
      id: typeof Schemas.ProjectId.Type,
    ) {
      yield* records.remove(Projects, id);
    });

    const registerNotebook = Effect.fn("Host.registerNotebook")(
      function* (notebook: typeof Schemas.Notebook.Type, request?: string) {
        yield* get(Projects, notebook.project_id);
        const current = yield* records.get(Notebooks, notebook.id);
        if (Option.isSome(current) && current.value.project_id !== notebook.project_id) {
          return yield* new Problems.ConflictProblem({
            detail: `Notebook ${notebook.id} belongs to another project.`,
          });
        }
        if (Equal.equals(current, Option.some(notebook))) return undefined;
        return yield* records.put(Notebooks, notebook, request);
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", Effect.die),
    );

    const unregisterNotebook = Effect.fn("Host.unregisterNotebook")(function* (
      id: typeof Schemas.NotebookId.Type,
      request?: string,
    ) {
      yield* records.remove(Notebooks, id, request);
    });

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
    });
    return Context.add(
      handlers,
      Host.Service,
      Host.Service.of({
        registerProject,
        unregisterProject,
        registerNotebook,
        unregisterNotebook,
      }),
    );
  }),
);

/**
 * Provides a {@link Client} that calls the catalog handlers in this process.
 *
 * Supply a SQLite client and `SecureRandom`. Build the layer once per host
 * so all readers receive changes from the same in-memory publisher.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const host = yield* Host.Service;
    const client = yield* RpcTest.makeClient(Rpcs, {
      spanPrefix: "Catalog",
      disableFatalDefects: true,
    });
    return Context.make(Client, client).pipe(Context.add(Host.Service, host));
  }),
).pipe(Layer.provide(layerRpcHandlers));
