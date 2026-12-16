/**
 * Lists the projects and notebooks available on a host.
 * @module
 *
 * Use `Catalog.Client` to discover a notebook or choose a project for a new
 * one. The catalog is read-only. Creating, renaming or deleting a notebook
 * updates its listing in the same transaction.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Host from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import { Rpc, type RpcClient, RpcGroup, RpcTest } from "effect/rpc";

import * as CatalogStore from "./CatalogStore.ts";

/** Defines the catalog operations available to a client. */
export const Rpcs = RpcGroup.make(
  // events
  Rpc.make("Events", {
    payload: {
      cursor: Schema.optional(Schema.String),
      kinds: Schema.optional(Schema.Array(Experimental.Schemas.ObjectKind)),
    },
    success: Host.StreamEvent,
    error: Problems.InvalidRequestProblem,
    stream: true,
  }),
  Rpc.make("Project", {
    payload: { id: Schemas.ProjectId },
    success: Schemas.Project,
    error: Problems.NotFoundProblem,
  }),
);

type RpcMethods = RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>>;

// Keep the RPC signatures inferred and attach documentation to the client methods.
interface ClientMethods extends RpcMethods {
  /**
   * Reads the catalog and follows changes until the reader disconnects.
   *
   * Without a cursor, the host sends a snapshot with each project before
   * its notebooks. Stop at `ready` for a snapshot, or keep reading for live
   * updates. Omit `kinds` to follow all records and their removals. An empty
   * list selects only `ready` and `reset`.
   *
   * To resume, pass the last processed event ID as `cursor` with the same
   * filters. On `reset`, discard the old catalog and use the new snapshot.
   * An empty cursor fails with `InvalidRequestProblem`.
   */
  readonly Events: RpcMethods["Events"];

  /** Returns the project with this ID or fails with `NotFoundProblem`. */
  readonly Project: RpcMethods["Project"];
}

/**
 * Reads the host's catalog through `Events` and looks up a project by ID.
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
export class Client extends Context.Service<Client, ClientMethods>()(
  "@marimo/host/Catalog/Client",
) {}

const handlers = Rpcs.toLayer(
  Effect.gen(function* () {
    const store = yield* CatalogStore.Service;
    return Rpcs.of({
      Events: ({ cursor, kinds }) =>
        cursor === ""
          ? Stream.fail(
              new Problems.InvalidRequestProblem({ detail: "The cursor cannot be empty." }),
            )
          : store.events(cursor, { kinds }),
      Project: ({ id }) => store.getProject(id),
    });
  }),
);

/**
 * Provides the handlers for {@link Rpcs} to an RPC server.
 *
 * The host creates a default project named `Notebooks` when the database has
 * no projects. The project ID survives restarts with the same database.
 */
export const layerRpcHandlers = handlers.pipe(Layer.provide(CatalogStore.layer));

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
