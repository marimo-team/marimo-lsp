/**
 * Creates and edits notebooks and streams changes to their readers.
 * @module
 *
 * Use `idOf` when creating a notebook. For a listed notebook, use the ID
 * from the catalog. The host loads its contents on first access.
 *
 * Each write commits the notebook changes and its reply in one SQLite
 * transaction. The host then publishes the changes and updates the catalog.
 * A catalog failure leaves the committed notebook intact.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, HashMap, Layer, Option, Stream } from "effect";
import { Digest } from "effect/crypto";
import { type RpcClient, type RpcGroup, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Catalog from "./Catalog.ts";
import * as Id from "./Id.ts";
import * as Document from "./Notebook/Document.ts";
import { layer as layerOnce, Once } from "./Notebook/Once.ts";
import { defaultOperations } from "./Notebook/Operations.ts";
import { Rpcs } from "./Notebook/Rpcs.ts";
import { type Contents, Storage } from "./Notebook/Storage.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";

export { type Contents, Once, Rpcs, Storage };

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

    // The caller can supply a different SQL client. Records must join the
    // transaction that stores the notebook's retry receipt.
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
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));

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
        const contents = yield* storage.load(notebook);
        const cells = yield* Effect.forEach(
          contents.cells,
          Effect.fnUntraced(function* (cell) {
            return { ...cell, id: cell.id ?? Schemas.CellId.make(yield* Id.make("cell")) };
          }),
        );
        const document = yield* Document.make(id, cells, contents.appConfig);
        yield* records.put(Notebooks, notebook);
        for (const cell of HashMap.values(document.cells)) yield* records.put(Cells, cell);
        yield* records.put(Documents, {
          ...document.record,
          saved_etag: contents.saved ? document.record.etag : null,
        });
        for (const execution of contents.executions ?? [])
          yield* records.put(Executions, execution);
        for (const output of contents.outputs ?? []) yield* records.put(Outputs, output);
        for (const entry of contents.console ?? []) yield* records.put(Console, entry);
      }
      if (operation && !notebook.operations.includes(operation)) {
        return yield* new Problems.ForbiddenProblem({
          detail: `Notebook ${id} does not allow ${operation}.`,
        });
      }
      return { records, notebook };
    });

    const openDocument = Effect.fnUntraced(function* (
      operation: "notebook.edit" | "notebook.save",
      { id, expectedEtag }: { id: NotebookId; expectedEtag?: typeof Schemas.Etag.Type | undefined },
    ) {
      const { records } = yield* openNotebook(id, operation);
      const record = Option.getOrThrow(yield* records.get(Documents, id));
      if (expectedEtag !== undefined && expectedEtag !== record.etag) {
        return yield* new Problems.PreconditionFailedProblem({
          detail: "The document has changed since it was read.",
          index: 0,
          cell: null,
          document: record,
        });
      }
      return { records, record };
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
        const project = yield* catalog.Project({ id: payload.project });
        if (!project.operations.includes("notebook.create")) {
          return yield* new Problems.ForbiddenProblem({
            detail: "This project does not allow notebook creation.",
          });
        }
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
        const { records, record } = yield* openDocument("notebook.edit", payload);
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
        const { records, record } = yield* openDocument("notebook.save", payload);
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

/** Pairs the accepted document with the source of every cell in display order. */
export interface Revision {
  /** Pass `etag` to `Edit` as `expectedEtag` to guard against concurrent edits. */
  readonly document: typeof Schemas.Document.Type;
  /** The cell at each index has the ID at the same index in `document.order`. */
  readonly cells: ReadonlyArray<typeof Schemas.Cell.Type & { readonly code: string }>;
}

/**
 * Streams the current revision followed by each complete document update.
 *
 * The first value includes all cells received before `ready`. Later values
 * include all changes through the corresponding `document` event. Use
 * {@link getRevision} for a single read. If a slow reader's queue fills, the
 * stream ends after draining and a new subscription reads a fresh snapshot.
 */
export const revisions = (client: typeof Client.Service, id: NotebookId) =>
  Stream.suspend(() => {
    const cells = new Map<string, typeof Schemas.Cell.Type>();
    let document: typeof Schemas.Document.Type | undefined;
    let live = false;
    return client.Events({ id, kinds: ["document", "cell"] }).pipe(
      Stream.map((event): Revision | undefined => {
        switch (event.event) {
          case "cell":
            cells.set(event.data.cell.id, event.data.cell);
            return undefined;
          case "cell.removed":
            cells.delete(event.data.id);
            return undefined;
          case "document":
            document = event.data.document;
            if (!live) return undefined;
            break;
          case "ready":
            live = true;
            break;
          default:
            return undefined;
        }
        if (!document) throw new Error("Missing notebook document");
        return {
          document,
          cells: document.order.map((id) => {
            const cell = cells.get(id);
            if (!cell || cell.code === null) throw new Error("Missing local cell source");
            return { ...cell, code: cell.code };
          }),
        };
      }),
      Stream.filter((revision) => revision !== undefined),
    );
  });

/**
 * Reads the current accepted revision and closes the subscription.
 *
 * Use {@link revisions} to keep following the document as clients edit it.
 */
export const getRevision = Effect.fn("Notebook.getRevision")(function* (
  client: typeof Client.Service,
  id: NotebookId,
) {
  return yield* revisions(client, id).pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
});
