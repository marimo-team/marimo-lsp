/**
 * Creates and edits notebooks and streams changes to their readers.
 * @module
 *
 * The host assigns each notebook an ID. A client gets the ID from
 * `Create` or the catalog and uses it for all subsequent calls.
 *
 * Each write commits the notebook changes, any catalog changes and the
 * reply in one SQLite transaction. Readers see the changes after commit.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Function,
  Layer,
  Option,
  PrimaryKey,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { Digest } from "effect/crypto";
import { Rpc, type RpcClient, RpcGroup, RpcMiddleware, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as CatalogStore from "./CatalogStore.ts";
import * as Document from "./Document.ts";
import * as Id from "./Id.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

/**
 * Returns the original reply when a client retries a successful write.
 *
 * Each key identifies one request across all notebooks on the host.
 * During the five-minute retry window, reusing a key for a different
 * operation or payload fails with `ConflictProblem`. Once the window
 * expires, the host treats the request as new.
 *
 * A failed write reserves no key. An empty key or a key longer than
 * 256 characters fails with `InvalidRequestProblem`.
 */
export class Once extends RpcMiddleware.Service<Once>()("@marimo/host/Notebook/Once", {
  error: Schema.Union([Problems.ConflictProblem, Problems.InvalidRequestProblem]),
}) {}

/**
 * Defines the notebook operations in the host protocol.
 *
 * The `key` of a write corresponds to the protocol's `Idempotency-Key`.
 * {@link Once} handles retries before the request reaches its handler.
 */
export const Rpcs = RpcGroup.make(
  // notebook.create
  Rpc.make("Create", {
    payload: {
      project: Schemas.ProjectId,
      name: Schema.String,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Notebook,
    error: Schema.Union([Problems.NotFoundProblem, Problems.ConflictProblem]),
  }),
  // notebook.update
  Rpc.make("Rename", {
    payload: {
      id: Schemas.NotebookId,
      name: Schema.String,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Notebook,
    error: Problems.NotFoundProblem,
  }),
  // notebook.delete
  Rpc.make("Delete", {
    payload: { id: Schemas.NotebookId, key: Schema.String },
    primaryKey: (payload) => payload.key,
    error: Problems.NotFoundProblem,
  }),
  // notebook.edit
  Rpc.make("Edit", {
    payload: {
      id: Schemas.NotebookId,
      changes: Schemas.EditRequest.fields.changes,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.EditResponse,
    error: Schema.Union([
      Problems.NotFoundProblem,
      Problems.PreconditionFailedProblem,
      Problems.InvalidRequestProblem,
    ]),
  }),
)
  // Only writes have a request key. Events can resume from a cursor.
  .middleware(Once)
  .add(
    // notebook.events
    Rpc.make("Events", {
      payload: {
        id: Schemas.NotebookId,
        cursor: Schema.optional(Schema.String),
        kinds: Schema.optional(Schema.Array(Experimental.Schemas.ObjectKind)),
        run: Schema.optional(Schemas.RunId),
        identity: Schema.optional(Schema.String),
      },
      success: Experimental.Notebook.StreamEvent,
      error: Schema.Union([Problems.NotFoundProblem, Problems.InvalidRequestProblem]),
      stream: true,
    }),
  );

const Notebooks = Records.kind("notebook", Schemas.Notebook, {
  id: (notebook) => notebook.id,
});
const Documents = Records.kind("document", Schemas.Document, {
  id: (document) => document.notebook_id,
});
const Cells = Records.kind("cell", Schemas.Cell, { id: (cell) => cell.id });

type NotebookId = typeof Schemas.NotebookId.Type;
type StreamEvent = typeof Experimental.Notebook.StreamEvent.Type;

const operations = ["notebook.update", "notebook.delete", "notebook.edit"];

const notFound = (id: NotebookId) =>
  new Problems.NotFoundProblem({ detail: `No notebook with id ${id}.` });

const retryWindowMs = Duration.toMillis(Duration.minutes(5));
const maxKeyLength = 256;

const encoder = new TextEncoder();

// Property order may change when another client retries the same request.
const sortObjectKeys = (_key: string, value: unknown) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};

/** Builds one JSON codec per RPC for storing and replaying successful replies. */
const getReplyCodec = Function.memoize((rpc: Rpc.AnyWithProps) => {
  // SAFETY: `Once` only encodes the result of this RPC's own handler. It
  // decodes a stored reply only after matching the hash of the RPC tag and
  // payload, so reusing a key cannot select another RPC's reply.
  // Every RPC wrapped by `Once` must return a single value whose schema
  // needs no services to encode or decode. Keep streams outside `Once`.
  // @ts-expect-error Middleware erases the link between the RPC and its result.
  const success: Schema.Codec<RpcMiddleware.SuccessValue, unknown> = rpc.successSchema;
  const codec = Schema.fromJsonString(Schema.toCodecJson(success));
  return {
    encode: Schema.encodeEffect(codec),
    decode: Schema.decodeUnknownEffect(codec),
  };
});

const layerOnce = Layer.effect(
  Once,
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const digest = yield* Digest.Digest;
    // The SQL client releases the connection before afterCommit finishes.
    // Hold the lock through publication so readers see writes in commit order.
    const writeLock = yield* Semaphore.make(1);
    yield* Effect.orDie(sql`
      CREATE TABLE IF NOT EXISTS host_receipts (
        key TEXT PRIMARY KEY,
        request TEXT NOT NULL,
        reply TEXT NOT NULL,
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL
      )`);

    return Once.of(
      Effect.fnUntraced(function* (handleRequest, options) {
        if (!PrimaryKey.isPrimaryKey(options.payload)) {
          return yield* Effect.die(new Error("Once requires an RPC with a primary key."));
        }
        const key = PrimaryKey.value(options.payload);
        if (key === "") {
          return yield* new Problems.InvalidRequestProblem({
            detail: "Request key is required.",
          });
        }
        if (key.length > maxKeyLength) {
          return yield* new Problems.InvalidRequestProblem({
            detail: `Request key must be at most ${maxKeyLength} characters.`,
          });
        }
        const codec = getReplyCodec(options.rpc);
        const requestHash = yield* digest.digestHex(
          Digest.sha256,
          encoder.encode(JSON.stringify([options.rpc._tag, options.payload], sortObjectKeys)),
        );
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const [receipt] = yield* sql<{ request: string; reply: string }>`
                SELECT request, reply FROM host_receipts
                WHERE key = ${key} AND expires > ${now}`;
              if (receipt !== undefined) {
                if (receipt.request !== requestHash) {
                  return yield* new Problems.ConflictProblem({
                    detail: `Request key ${key} was used for another request.`,
                  });
                }
                return yield* Effect.orDie(codec.decode(receipt.reply));
              }
              const reply = yield* handleRequest;
              const encodedReply = yield* Effect.orDie(codec.encode(reply));
              yield* sql`DELETE FROM host_receipts WHERE expires <= ${now}`;
              yield* sql`
                INSERT INTO host_receipts (key, request, reply, created, expires)
                VALUES (${key}, ${requestHash}, ${encodedReply}, ${now}, ${now + retryWindowMs})`;
              return reply;
            }),
          )
          .pipe((effect) => writeLock.withPermit(effect), Effect.catchTag("SqlError", Effect.die));
      }),
    );
  }),
);

type RpcMethods = RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>>;

// Keep the RPC signatures inferred and attach documentation to the client methods.
interface ClientMethods extends RpcMethods {
  /**
   * Creates an empty notebook in an existing project and returns its catalog record.
   *
   * Use the returned `id` for subsequent calls. Retrying with the same key
   * within five minutes returns the same notebook ID. An unknown project
   * fails with `NotFoundProblem`.
   */
  readonly Create: RpcMethods["Create"];

  /**
   * Updates the notebook's name in the catalog and its own stream.
   *
   * Renaming leaves the document version unchanged. Repeating the current
   * name publishes no events.
   */
  readonly Rename: RpcMethods["Rename"];

  /**
   * Removes the notebook, its cells and its catalog listing.
   *
   * Open streams end after their queued events drain. The notebook's
   * cursors become invalid. Retrying the same delete within the retry
   * window succeeds even though the notebook is gone.
   */
  readonly Delete: RpcMethods["Delete"];

  /**
   * Applies a batch of cell changes as one edit.
   *
   * Each change sees the results of earlier changes in the batch. The host
   * checks all etags against the starting revision. If a precondition fails,
   * `PreconditionFailedProblem.index` identifies the first failing change,
   * counting from zero. An invalid cell order fails with
   * `InvalidRequestProblem`. A failed edit saves and publishes nothing.
   *
   * The reply contains the resulting document record and a map of edited
   * cell IDs to their final versions, etags and fingerprints. Deleted cells
   * map to `null`.
   */
  readonly Edit: RpcMethods["Edit"];

  /**
   * Reads one notebook and follows its committed changes.
   *
   * Omit `cursor` to start with a snapshot. At `ready`, save the event ID
   * and advance it as you process live events. To resume, pass the last
   * processed ID as `cursor` with the same filters. Replay can skip earlier
   * versions of a changed record. On `reset`, discard the old state and
   * rebuild it from the next snapshot.
   *
   * `kinds` selects records and their removals. Omit it for all kinds or
   * pass `[]` for only `ready` and `reset`. The `run` filter restricts
   * results to that run. The local host ignores attachment `identity`.
   *
   * An empty cursor fails with `InvalidRequestProblem`. Opening a stream
   * for a missing or deleted notebook fails with `NotFoundProblem`.
   */
  readonly Events: RpcMethods["Events"];
}

/**
 * Creates notebooks, edits them by ID and follows their event streams.
 *
 * Choose a fresh `key` for each write. Reuse it only to retry the same
 * request within five minutes. See {@link Once} for the retry rules.
 *
 * @example
 * ```ts
 * import { Notebook } from "@marimo-team/host";
 * import type * as Schemas from "@marimo-team/host-protocol/Schemas";
 * import { Effect } from "effect";
 *
 * const create = (project: typeof Schemas.ProjectId.Type, key: string) =>
 *   Effect.gen(function* () {
 *     const notebooks = yield* Notebook.Client;
 *     return yield* notebooks.Create({ project, name: "Untitled", key });
 *   });
 * ```
 */
export class Client extends Context.Service<Client, ClientMethods>()(
  "@marimo/host/Notebook/Client",
) {}

const handlers = Rpcs.toLayer(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.Service;
    const sql = yield* SqlClient.SqlClient;
    const readers = Readers.make<StreamEvent>();

    const makeRecords = (id: NotebookId) =>
      Records.make(`notebook/${id}`, {
        events: Experimental.Notebook.StreamEvent,
        publish: readers.publish,
      });

    return Rpcs.of({
      Events: (payload) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (payload.cursor === "") {
              return yield* new Problems.InvalidRequestProblem({
                detail: "The cursor cannot be empty.",
              });
            }
            const records = yield* makeRecords(payload.id);
            const filters = { kinds: payload.kinds, run: payload.run };
            // A delete must either precede the whole read or reach the live reader.
            const open = records.get(Notebooks, payload.id).pipe(
              Effect.filterOrFail(Option.isSome, () => notFound(payload.id)),
              Effect.andThen(records.open(payload.cursor, filters)),
              sql.withTransaction,
              Effect.catchTag("SqlError", Effect.die),
            );
            return readers.follow(records.stream, filters, open);
          }),
        ),
      Create: Effect.fnUntraced(function* (payload) {
        yield* catalog.getProject(payload.project);
        const id = Schemas.NotebookId.make(yield* Id.make("nb"));
        const records = yield* makeRecords(id);
        if (Option.isSome(yield* records.get(Notebooks, id))) {
          return yield* new Problems.ConflictProblem({
            detail: `Notebook ${id} already exists.`,
          });
        }
        const document = yield* Document.make(id);
        const notebook = {
          id,
          project_id: payload.project,
          path: null,
          name: payload.name,
          operations,
          modified_at: null,
        };
        yield* records.put(Notebooks, notebook, payload.key);
        yield* records.put(Documents, document.record, payload.key);
        yield* catalog.putNotebook(notebook, payload.key);
        return notebook;
      }),
      Rename: Effect.fnUntraced(function* (payload) {
        const records = yield* makeRecords(payload.id);
        const current = yield* records.get(Notebooks, payload.id);
        if (Option.isNone(current)) return yield* notFound(payload.id);
        if (current.value.name === payload.name) return current.value;
        const notebook = { ...current.value, name: payload.name };
        yield* records.put(Notebooks, notebook, payload.key);
        yield* catalog.putNotebook(notebook, payload.key);
        return notebook;
      }),
      Delete: Effect.fnUntraced(function* (payload) {
        const records = yield* makeRecords(payload.id);
        const removed = yield* records.remove(Notebooks, payload.id, payload.key);
        if (!removed) return yield* notFound(payload.id);
        yield* records.clear;
        yield* catalog.removeNotebook(payload.id, payload.key);
        // The removal is queued before the readers close.
        return yield* sql.afterCommit(readers.end(records.stream));
      }),
      Edit: Effect.fnUntraced(function* (payload) {
        const records = yield* makeRecords(payload.id);
        const record = yield* records.get(Documents, payload.id);
        if (Option.isNone(record)) return yield* notFound(payload.id);
        const applied = yield* Document.apply(
          Document.fromRecords(record.value, yield* records.all(Cells)),
          payload.changes,
        );
        yield* Effect.forEach(
          applied.writes,
          Document.Write.$match({
            Cell: (write) => records.put(Cells, write.cell, payload.key),
            CellRemoved: (write) => Effect.asVoid(records.remove(Cells, write.id, payload.key)),
            Document: (write) => records.put(Documents, write.record, payload.key),
          }),
          { discard: true },
        );
        return { document: applied.document.record, cells: applied.cells };
      }),
    });
  }),
);

/**
 * Provides the notebook handlers and {@link Once} middleware to an RPC server.
 *
 * Serve this group separately from `Catalog.Rpcs`. Both define an `Events`
 * procedure, and Effect identifies handlers by procedure name.
 *
 * Share one layer across all notebooks in a database. SQLite stores the
 * records and retry replies. The host keeps its readers and write lock in
 * memory.
 *
 * Each reader can buffer 1,024 events. If another event arrives while the
 * buffer is full, the stream ends after delivering the buffered events.
 * Reconnect with the last cursor you processed to catch up.
 */
export const layerRpcHandlers = Layer.merge(handlers, layerOnce).pipe(
  Layer.provide(CatalogStore.layer),
);

/**
 * Provides a {@link Client} that calls the notebook handlers in this process.
 *
 * Build `Layer.merge(Catalog.layer, Notebook.layer)` once per host.
 * Supply a SQLite client, `Digest` and `SecureRandom` to the combined layer.
 */
export const layer = Layer.effect(
  Client,
  RpcTest.makeClient(Rpcs, { spanPrefix: "Notebook", disableFatalDefects: true }),
).pipe(Layer.provide(layerRpcHandlers));
