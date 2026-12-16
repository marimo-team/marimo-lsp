/**
 * Lists the projects and notebooks available on a host.
 * @module
 *
 * A listing gives clients the ID and available operations without loading
 * any cells. The host publishes listing changes after committing a notebook
 * change. A failed catalog update can leave a listing out of date.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Host from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Equal, Layer, Option, Schema, Stream } from "effect";
import { Rpc, type RpcClient, RpcGroup, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Id from "./Id.ts";
import { defaultOperations } from "./Notebook/Operations.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

/** Defines the catalog queries and the internal RPCs that maintain notebook listings. */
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
    success: Host.StreamEvent,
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
  /**
   * Adds a notebook to the catalog or updates its listing if it changed.
   *
   * The host can list a notebook before opening it.
   * Only the host calls this RPC.
   */
  Rpc.make("PutNotebook", {
    payload: {
      notebook: Schemas.Notebook,
      /** The key of the request that changed the notebook, if any. */
      request: Schema.optional(Schema.String),
    },
    error: Problems.NotFoundProblem,
  }),
  /**
   * Removes a listing if present, leaving the notebook itself intact.
   *
   * Only the host calls this RPC.
   */
  Rpc.make("RemoveNotebook", {
    payload: {
      id: Schemas.NotebookId,
      /** The key of the request that deleted the notebook, if any. */
      request: Schema.optional(Schema.String),
    },
  }),
);

/**
 * Lists projects and notebooks and looks them up by ID.
 *
 * The catalog lists notebook IDs and names. Use the notebook's own event
 * stream to read its cells.
 *
 * @example
 * ```ts
 * import { Catalog } from "@marimo-team/host";
 * import { Effect, Stream } from "effect";
 *
 * const snapshot = Effect.gen(function* () {
 *   const catalog = yield* Catalog.Client;
 *   return yield* catalog.Events({ kinds: ["project", "notebook"] }).pipe(
 *     Stream.takeUntil((event) => event.event === "ready"),
 *     Stream.runCollect,
 *   );
 * });
 * ```
 */
export class Client extends Context.Service<
  Client,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>>
>()("@marimo/host/Catalog/Client") {}

/**
 * Sets the operations the host advertises when the catalog starts.
 *
 * The default project allows creation only if `notebook.create` is included
 * when the project is created. Each notebook listing carries its own operations.
 * For example, a host that leaves saves to an editor can advertise just
 * `notebook.edit` on both the host and its listings.
 */
export class Operations extends Context.Service<Operations, readonly string[]>()(
  "@marimo/host/Catalog/Operations",
) {}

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
export const layerRpcHandlers = Rpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Records.setup;
    const operations = Option.getOrElse(yield* Effect.serviceOption(Operations), () => [
      "notebook.create",
      ...defaultOperations,
    ]);

    const readers = Readers.make<typeof Host.StreamEvent.Type>();
    const records = yield* Records.make("catalog", {
      events: Host.StreamEvent,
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
            operations: operations.filter((op) => op === "notebook.create"),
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

    return Rpcs.of({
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
      PutNotebook: Effect.fnUntraced(
        function* (payload) {
          yield* get(Projects, payload.notebook.project_id);
          const listed = yield* records.get(Notebooks, payload.notebook.id);
          if (Equal.equals(listed, Option.some(payload.notebook))) return;
          yield* records.put(Notebooks, payload.notebook, payload.request);
        },
        sql.withTransaction,
        Effect.catchTag("SqlError", Effect.die),
      ),
      RemoveNotebook: (payload) =>
        Effect.asVoid(records.remove(Notebooks, payload.id, payload.request)),
    });
  }),
);

/**
 * Provides a {@link Client} that calls the catalog handlers in this process.
 *
 * Supply a SQLite client and `SecureRandom`. Build the layer once per host
 * so all readers receive changes from the same in-memory publisher.
 */
export const layer = Layer.effect(
  Client,
  RpcTest.makeClient(Rpcs, { spanPrefix: "Catalog", disableFatalDefects: true }),
).pipe(Layer.provide(layerRpcHandlers));
