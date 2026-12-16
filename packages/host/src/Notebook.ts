/**
 * Creates and edits notebooks and streams changes to their readers.
 * @module
 *
 * Every call names a notebook by ID. Use `idOf` when creating a notebook
 * or look up an existing notebook in the catalog.
 *
 * Each write commits the notebook changes and its reply in one SQLite
 * transaction. The host then publishes the changes and updates the catalog.
 * A catalog failure leaves the committed notebook intact.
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
  HashMap,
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

import * as Catalog from "./Catalog.ts";
import * as Document from "./Document.ts";
import * as Id from "./Id.ts";
import * as Json from "./Json.ts";
import { defaultOperations } from "./Notebook/Operations.ts";
import { Storage } from "./Notebook/Storage.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

export { type Source, Storage } from "./Notebook/Storage.ts";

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
  /**
   * Creates an empty notebook in an existing project.
   *
   * Derive `id` from the creation key with `Notebook.idOf`. Once the retry
   * window expires, reusing the ID fails with `ConflictProblem` even if the
   * original notebook was deleted.
   */
  Rpc.make("Create", {
    payload: {
      id: Schemas.NotebookId,
      project: Schemas.ProjectId,
      name: Schema.String,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Notebook,
    error: Schema.Union([Problems.NotFoundProblem, Problems.ConflictProblem]),
  }),
  // notebook.update
  /**
   * Renames the notebook without changing the document version.
   *
   * The host publishes the new name to the catalog after the rename commits.
   * Repeating the current name publishes no events.
   */
  Rpc.make("Rename", {
    payload: {
      id: Schemas.NotebookId,
      name: Schema.String,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Notebook,
    error: Problems.Common,
  }),
  // notebook.delete
  /**
   * Deletes the notebook's records and asks the catalog to remove its listing.
   *
   * The notebook's cursors expire and open streams end after their queues drain.
   * Deleting the records leaves any external file intact.
   */
  Rpc.make("Delete", {
    payload: { id: Schemas.NotebookId, key: Schema.String },
    primaryKey: (payload) => payload.key,
    error: Problems.Common,
  }),
  // notebook.edit
  /**
   * Applies an ordered batch of changes as one edit.
   *
   * Each change sees preceding changes in the batch. The host checks etags
   * against the starting revision. A stale etag rejects the whole edit and
   * `PreconditionFailedProblem.index` identifies the first failing change.
   *
   * The reply pairs the resulting document with the final version, etag
   * and fingerprint of each edited cell. Deleted cells map to `null`.
   */
  Rpc.make("Edit", {
    payload: {
      id: Schemas.NotebookId,
      changes: Schemas.EditRequest.fields.changes,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.EditResponse,
    error: Schema.Union([...Problems.Common.members, Problems.PreconditionFailedProblem]),
  }),
  // notebook.save
  /**
   * Marks the current document revision as saved without changing its version.
   *
   * A new notebook has a null `saved_etag` until its first save. If the host
   * provides storage, it writes the snapshot before updating `saved_etag`.
   */
  Rpc.make("Save", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      /** The host rejects the save before writing if the current etag differs. */
      expectedEtag: Schema.optional(Schemas.Etag),
      ...Schemas.SaveRequest.fields,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.EditResponse,
    error: Schema.Union([
      ...Problems.Common.members,
      Problems.PreconditionFailedProblem,
      Problems.DecisionRequiredProblem,
    ]),
  }),
)
  // Only writes have a request key. Events can resume from a cursor.
  .middleware(Once)
  .add(
    // notebook.events
    /**
     * Streams a notebook's current records and subsequent changes.
     *
     * Without a cursor the stream starts with a snapshot. A valid cursor
     * resumes with changes since that position, which may omit intermediate
     * versions of a record. A `reset` precedes a replacement snapshot when
     * the host can no longer resume. Both paths reach `ready` before live events.
     */
    Rpc.make("Events", {
      payload: {
        id: Schemas.NotebookId,
        /** The last event ID processed with the same filters. */
        cursor: Schema.optional(Schema.String),
        /** Omit for all records and removals. An empty list selects only `ready` and `reset`. */
        kinds: Schema.optional(Schema.Array(Experimental.Schemas.ObjectKind)),
        /** Restricts the stream to records belonging to this run. */
        run: Schema.optional(Schemas.RunId),
        /** The local host currently ignores attachment identity. */
        identity: Schema.optional(Schema.String),
      },
      success: Experimental.Notebook.StreamEvent,
      error: Problems.Common,
      stream: true,
    }),
  );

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
 *     const id = yield* Notebook.idOf(key);
 *     return yield* notebooks.Create({ id, project, name: "Untitled", key });
 *   });
 * ```
 */
export class Client extends Context.Service<
  Client,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>>
>()("@marimo/host/Notebook/Client") {}

const Notebooks = Records.kind("notebook", Schemas.Notebook, {
  id: (notebook) => notebook.id,
});
const Documents = Records.kind("document", Schemas.Document, {
  id: (document) => document.notebook_id,
});
const Cells = Records.kind("cell", Schemas.Cell, { id: (cell) => cell.id });
const Executions = Records.kind("execution", Schemas.Execution, {
  id: (execution) => execution.id,
  run: (execution) => execution.run_id ?? undefined,
});
const Outputs = Records.kind("output", Schemas.Output, {
  id: (output) => output.id,
  owner: (output) => ({ kind: "execution", id: output.execution_id }),
});
const Console = Records.kind("console", Schemas.Console, {
  id: (entry) => entry.id,
  owner: (entry) => ({ kind: "execution", id: entry.execution_id }),
});

type NotebookId = typeof Schemas.NotebookId.Type;
type StreamEvent = typeof Experimental.Notebook.StreamEvent.Type;

const streamName = (id: NotebookId) => `notebook/${id}`;

const retryWindowMs = Duration.toMillis(Duration.minutes(5));
const maxKeyLength = 256;

const encoder = new TextEncoder();

/**
 * Derives a notebook ID from the creation key so the host can route the
 * first request and its retries to the same notebook.
 */
export const idOf = Effect.fn("Notebook.idOf")(function* (key: string) {
  const digest = yield* Digest.Digest;
  const bytes = yield* digest.digest(Digest.sha256, encoder.encode(`notebook\n${key}`));
  return Schemas.NotebookId.make(Id.from("nb", bytes));
});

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
          encoder.encode(JSON.stringify([options.rpc._tag, options.payload], Json.sortKeys)),
        );
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const rows = yield* sql<{ request: string; reply: string }>`
                SELECT request, reply FROM host_receipts
                WHERE key = ${key} AND expires > ${now}`;
              const receipt = rows[0];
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

const handlers = Rpcs.toLayer(
  Effect.gen(function* () {
    yield* Records.setup;
    const catalog = yield* Catalog.Client;
    const storage = Option.getOrUndefined(yield* Effect.serviceOption(Storage));
    const sql = yield* SqlClient.SqlClient;
    // A catalog removal can lag or fail. Remember deleted IDs so that a
    // stale listing can never cause another load, even after a restart.
    yield* Effect.orDie(
      sql`CREATE TABLE IF NOT EXISTS host_deleted_notebooks (id TEXT PRIMARY KEY)`,
    );
    const readers = Readers.make<StreamEvent>();

    // The notebook has already committed when Records publishes its events.
    // Report a failed catalog update without failing the original request.
    const notifyCatalog = <E>(update: Effect.Effect<void, E>) =>
      Effect.catchCause(update, (cause) =>
        Effect.logError("Could not update the notebook catalog", cause),
      );

    const makeRecords = (id: NotebookId) =>
      Records.make(streamName(id), {
        events: Experimental.Notebook.StreamEvent,
        publish: Effect.fnUntraced(function* (written) {
          const event = written.event;
          const request = event.data.request_id;
          // Initial records already appear in the opening snapshot. Queuing
          // them as live updates can exhaust the reader's buffer.
          if (request === undefined) return;
          yield* readers.publish(written);
          if (event.event === "notebook") {
            yield* notifyCatalog(catalog.PutNotebook({ notebook: event.data.notebook, request }));
          } else if (event.event === "notebook.removed") {
            yield* readers.end(written.stream);
            yield* notifyCatalog(catalog.RemoveNotebook({ id, request }));
          }
        }),
      });

    const isDeleted = Effect.fnUntraced(function* (id: NotebookId) {
      const rows = yield* Effect.orDie(sql`SELECT 1 FROM host_deleted_notebooks WHERE id = ${id}`);
      return rows.length > 0;
    });

    // The caller's transaction serializes first access with edits and other
    // readers. A failed load leaves no partial snapshot behind.
    const openNotebook = Effect.fnUntraced(function* (
      id: NotebookId,
      operation?: (typeof defaultOperations)[number],
    ) {
      const records = yield* makeRecords(id);
      let notebook = Option.getOrUndefined(yield* records.get(Notebooks, id));
      if (!notebook) {
        if (!storage || (yield* isDeleted(id))) {
          return yield* new Problems.NotFoundProblem({ detail: `No notebook with id ${id}.` });
        }
        notebook = yield* catalog.Notebook({ id });
        const source = yield* storage.load(id);
        const document = yield* Document.make(id, source.cells, source.appConfig);
        yield* records.put(Notebooks, notebook);
        for (const cell of HashMap.values(document.cells)) yield* records.put(Cells, cell);
        yield* records.put(Documents, { ...document.record, saved_etag: document.record.etag });
        for (const execution of source.executions ?? []) yield* records.put(Executions, execution);
        for (const output of source.outputs ?? []) yield* records.put(Outputs, output);
        for (const entry of source.console ?? []) yield* records.put(Console, entry);
      }
      if (operation && !notebook.operations.includes(operation)) {
        return yield* new Problems.ForbiddenProblem({
          detail: `Notebook ${id} does not allow ${operation}.`,
        });
      }
      return { records, notebook };
    });

    return Rpcs.of({
      Events: (payload) => {
        if (payload.cursor === "") {
          return Stream.fail(
            new Problems.InvalidRequestProblem({ detail: "The cursor cannot be empty." }),
          );
        }
        const filters = { kinds: payload.kinds, run: payload.run };
        // A delete must either precede the whole read or reach the live reader.
        const open = openNotebook(payload.id).pipe(
          Effect.flatMap((opened) => opened.records.open(payload.cursor, filters)),
          sql.withTransaction,
          Effect.catchTag("SqlError", Effect.die),
        );
        return readers.follow(streamName(payload.id), filters, open);
      },
      Create: Effect.fnUntraced(function* (payload) {
        yield* catalog.Project({ id: payload.project });
        const id = payload.id;
        const records = yield* makeRecords(id);
        if (
          Option.isSome(yield* records.get(Notebooks, id)) ||
          (yield* isDeleted(id)) ||
          (yield* Effect.isSuccess(catalog.Notebook({ id })))
        ) {
          return yield* new Problems.ConflictProblem({
            detail: `Notebook ID ${id} is already in use.`,
          });
        }
        const document = yield* Document.make(id);
        const notebook = {
          id,
          project_id: payload.project,
          path: null,
          name: payload.name,
          operations: defaultOperations,
          modified_at: null,
        };
        yield* records.put(Notebooks, notebook, payload.key);
        yield* records.put(Documents, document.record, payload.key);
        return notebook;
      }),
      Rename: Effect.fnUntraced(function* (payload) {
        const opened = yield* openNotebook(payload.id, "notebook.update");
        if (opened.notebook.name === payload.name) return opened.notebook;
        const notebook = { ...opened.notebook, name: payload.name };
        yield* opened.records.put(Notebooks, notebook, payload.key);
        return notebook;
      }),
      Delete: Effect.fnUntraced(function* (payload) {
        const records = (yield* openNotebook(payload.id, "notebook.delete")).records;
        yield* records.remove(Notebooks, payload.id, payload.key);
        yield* Effect.orDie(sql`INSERT INTO host_deleted_notebooks (id) VALUES (${payload.id})`);
        return yield* records.clear;
      }),
      Edit: Effect.fnUntraced(function* (payload) {
        const records = (yield* openNotebook(payload.id, "notebook.edit")).records;
        const record = Option.getOrThrow(yield* records.get(Documents, payload.id));
        const applied = yield* Document.apply(
          Document.fromRecords(record, yield* records.all(Cells)),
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
      Save: Effect.fnUntraced(function* (payload) {
        const records = (yield* openNotebook(payload.id, "notebook.save")).records;
        const record = Option.getOrThrow(yield* records.get(Documents, payload.id));
        if (payload.expectedEtag !== undefined && payload.expectedEtag !== record.etag) {
          return yield* new Problems.PreconditionFailedProblem({
            detail: "The document has changed since it was read.",
            index: 0,
            cell: null,
            document: record,
          });
        }
        if (storage) {
          const snapshot = yield* records.open(undefined);
          yield* storage.save(payload.id, snapshot.events, {
            key: payload.key,
            decisions: payload.decisions,
          });
        }
        const document = { ...record, saved_etag: record.etag };
        if (record.etag !== record.saved_etag) yield* records.put(Documents, document, payload.key);
        return { document, cells: {} };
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
export const layerRpcHandlers = Layer.merge(handlers, layerOnce);

/**
 * Provides a {@link Client} that calls the notebook handlers in this process.
 *
 * Supply `Catalog.Client`, a SQLite client, `Digest` and `SecureRandom`.
 * The catalog and notebooks can use separate databases.
 */
export const layer = Layer.effect(
  Client,
  RpcTest.makeClient(Rpcs, { spanPrefix: "Notebook", disableFatalDefects: true }),
).pipe(Layer.provide(layerRpcHandlers));
