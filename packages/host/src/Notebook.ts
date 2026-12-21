/**
 * Manages notebooks, their runtimes and the events that clients follow.
 * @module
 *
 * Every call names a notebook by ID. Use `idOf` when creating a notebook
 * or look up an existing notebook in the catalog.
 *
 * Each write commits the notebook changes and its reply in one SQLite
 * transaction. The host then publishes the changes and updates the catalog.
 * A catalog failure leaves the committed notebook intact.
 */
import * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Array, Context, Effect, Equal, HashMap, Layer, Option, Semaphore, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { type RpcClient, type RpcGroup, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Catalog from "./Catalog.ts";
import * as Host from "./Host.ts";
import * as Id from "./Id.ts";
import * as Document from "./Notebook/Document.ts";
import * as Executions from "./Notebook/Executions.ts";
import { make as makeOnce, Once } from "./Notebook/Once.ts";
import { defaultOperations } from "./Notebook/Operations.ts";
import { Rpcs } from "./Notebook/Rpcs.ts";
import * as Runtime from "./Notebook/Runtime.ts";
import * as Readers from "./Readers.ts";
import * as Records from "./Records.ts";
import { type Contents, Storage } from "./Storage.ts";

/**
 * Creates and edits notebooks, manages their runtimes and streams changes.
 *
 * Choose a fresh `key` for each write. Reuse it only to retry the same
 * request within five minutes. See {@link Once} for the retry rules.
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

type NotebookId = typeof Schemas.NotebookId.Type;
type StreamEvent = Protocol.Notebook.StreamEvent;

const streamPrefix = "notebook/";
const streamName = (id: NotebookId) => streamPrefix + id;

const readDocument = Effect.fnUntraced(function* (opened: Runtime.OpenNotebook) {
  const record = Option.getOrThrow(yield* opened.records.get(Documents, opened.notebook.id));
  return Document.fromRecords(record, yield* opened.records.all(Cells));
});

/**
 * Connects the notebook client to the catalog and its registration methods.
 *
 * Share one layer per database so writes and reader notifications stay in
 * order. A reader that falls more than 1,024 events behind must reconnect
 * with its last cursor after draining the buffered events.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    yield* Records.setup;
    yield* Executions.setup;
    const catalog = yield* Catalog.Client;
    const catalogWriter = yield* Host.Service;
    const random = yield* SecureRandom.SecureRandom;
    // Hold the lock through afterCommit so a rename cannot overwrite a
    // newer registration or restore a withdrawn listing.
    const writeLock = yield* Semaphore.make(1);
    const once = yield* makeOnce(writeLock);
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

    const publish = Effect.fnUntraced(function* (written: Records.Written<StreamEvent>) {
      const event = written.event;
      const requestId = event.data.request_id;
      yield* readers.publish(written);
      if (event.event === "notebook") {
        yield* notifyCatalog(catalogWriter.registerNotebook(event.data.notebook, requestId));
      } else if (event.event === "notebook.removed") {
        yield* readers.end(written.stream);
        yield* notifyCatalog(catalogWriter.unregisterNotebook(event.data.id, requestId));
      } else if (event.event === "runtime") {
        yield* notifyCatalog(catalog.PutRuntime({ runtime: event.data.runtime, requestId }));
      }
    });

    // Use the notebook database even when the caller supplies a different SQL client.
    const makeRecords = (id: NotebookId, onWrite = publish) =>
      Records.make(streamName(id), {
        events: Protocol.Notebook.StreamEvent,
        publish: onWrite,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );

    const runtimes = yield* Runtime.make({
      streamPrefix,
      recordsFor: makeRecords,
      notebooks: Notebooks,
      writeLock,
    });

    const unregisterProject = Effect.fn("Host.unregisterProject")(
      catalogWriter.unregisterProject,
      Semaphore.withPermit(writeLock),
    );

    const isDeleted = Effect.fnUntraced(function* (id: NotebookId) {
      const rows = yield* Effect.orDie(sql`SELECT 1 FROM host_deleted_notebooks WHERE id = ${id}`);

      return Array.isReadonlyArrayNonEmpty(rows);
    });

    const registerNotebook = Effect.fn("Host.registerNotebook")(
      function* (notebook: typeof Schemas.Notebook.Type, requestId?: string) {
        // Publish the new metadata to readers without reflecting it back to the catalog.
        const records = yield* makeRecords(notebook.id, readers.publish);
        const maybeCurrent = yield* records.get(Notebooks, notebook.id);
        if (Option.isNone(maybeCurrent)) {
          const deleted = yield* isDeleted(notebook.id);
          if (deleted) {
            return yield* new Problems.ConflictProblem({
              detail: `Notebook ${notebook.id} has been deleted.`,
            });
          }
        } else if (maybeCurrent.value.project_id !== notebook.project_id) {
          return yield* new Problems.ConflictProblem({
            detail: `Notebook ${notebook.id} belongs to another project.`,
          });
        }

        yield* catalogWriter.registerNotebook(notebook, requestId);
        if (Option.isNone(maybeCurrent)) {
          return undefined;
        }

        // A runtime can change while its notebook is absent from the catalog.
        const maybeRuntime = yield* Runtime.getCurrent(records);
        if (Option.isSome(maybeRuntime)) {
          const update = catalog.PutRuntime({ runtime: maybeRuntime.value, requestId });
          yield* sql.afterCommit(notifyCatalog(update));
        }

        if (Equal.equals(maybeCurrent.value, notebook)) {
          return undefined;
        }
        return yield* records.put(Notebooks, notebook, requestId);
      },
      sql.withTransaction,
      Effect.catchTag("SqlError", Effect.die),
      Semaphore.withPermit(writeLock),
    );

    const unregisterNotebook = Effect.fn("Host.unregisterNotebook")(
      catalogWriter.unregisterNotebook,
      Semaphore.withPermit(writeLock),
    );

    // The caller's transaction serializes first access with edits and other
    // readers. A failed load leaves no partial snapshot behind.
    const openNotebook = Effect.fnUntraced(function* (
      id: NotebookId,
      operation?:
        | (typeof defaultOperations)[number]
        | "runtime.run"
        | "runtime.execute"
        | "runtime.cancel"
        | "runtime.interrupt"
        | "input.reply",
    ) {
      const records = yield* makeRecords(id);
      const maybeStored = yield* records.get(Notebooks, id);
      if (Option.isNone(maybeStored)) {
        const deleted = yield* isDeleted(id);
        if (deleted) {
          return yield* new Problems.NotFoundProblem({ detail: `No notebook with id ${id}.` });
        }
      }

      const notebook = Option.isSome(maybeStored)
        ? maybeStored.value
        : yield* catalog.Notebook({ id });
      if (operation && !notebook.operations.includes(operation)) {
        return yield* new Problems.ForbiddenProblem({
          detail: `Notebook ${id} does not allow ${operation}.`,
        });
      }

      if (Option.isNone(maybeStored)) {
        // Readers receive the initial records in their snapshot.
        const initial = yield* makeRecords(id, () => Effect.void);
        yield* initial.put(Notebooks, notebook);
        // Deleting an unopened listing needs only its metadata, even if its file is gone.
        if (operation === "notebook.delete") {
          return { records, notebook };
        }

        const contents: Contents = storage
          ? yield* storage.loadNotebook(notebook)
          : { cells: [], saved: false };
        const document = yield* Document.make(id, contents.cells, contents.appConfig);
        for (const cell of HashMap.values(document.cells)) yield* initial.put(Cells, cell);
        yield* initial.put(Documents, {
          ...document.record,
          saved_etag: contents.saved ? document.record.etag : null,
        });
        yield* Executions.restore(initial, contents);
      }

      return { records, notebook };
    });

    const handlers = yield* Rpcs.toHandlers({
      Start: Effect.fnUntraced(function* ({ id, key }) {
        const opened = yield* openNotebook(id, "runtime.start");
        return yield* runtimes.start(opened, key);
      }),
      Stop: Effect.fnUntraced(function* ({ id, key }) {
        const opened = yield* openNotebook(id, "runtime.stop");
        return yield* runtimes.stop(opened, key);
      }),
      Restart: Effect.fnUntraced(function* ({ id, key }) {
        const opened = yield* openNotebook(id, "runtime.restart");
        return yield* runtimes.restart(opened, key);
      }),
      Run: Effect.fnUntraced(function* (payload) {
        const opened = yield* openNotebook(payload.id, "runtime.run");
        const runtime = yield* runtimes.requireReady(opened);
        const document = yield* readDocument(opened);
        const cells = yield* Document.cellsForRun(document, payload.cells);
        return yield* runtimes.submitRun(opened, runtime, {
          key: payload.key,
          origin: { kind: "cells", cell_ids: payload.cells.map((cell) => cell.id) },
          cells,
        });
      }),
      Execute: Effect.fnUntraced(function* (payload) {
        const opened = yield* openNotebook(payload.id, "runtime.execute");
        const runtime = yield* runtimes.requireReady(opened);
        return yield* runtimes.submitRun(opened, runtime, {
          key: payload.key,
          origin: { kind: "code", code: payload.code },
        });
      }),
      Cancel: Effect.fnUntraced(function* ({ id, key, run }) {
        const opened = yield* openNotebook(id, "runtime.cancel");
        return yield* runtimes.cancel(opened, run, key);
      }),
      Interrupt: Effect.fnUntraced(function* ({ id, key }) {
        const opened = yield* openNotebook(id, "runtime.interrupt");
        return yield* runtimes.interrupt(opened, key);
      }),
      Reply: Effect.fnUntraced(function* (payload) {
        const opened = yield* openNotebook(payload.id, "input.reply");
        return yield* runtimes.reply(opened, payload);
      }),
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
        // A retry must replay the original reply even if the project has since disappeared.
        const project = yield* catalog.Project({ id: payload.project });
        if (project.root !== null) return yield* new Problems.UnsupportedOperationProblem();
        if (!project.operations.includes("notebook.create")) {
          return yield* new Problems.ForbiddenProblem({
            detail: `Project ${project.id} does not allow notebook.create.`,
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
        // A client may still have the ID after the host withdrew its listing.
        yield* catalog.Notebook({ id: payload.id });
        const opened = yield* openNotebook(payload.id, "notebook.update");
        if (opened.notebook.name === payload.name) return opened.notebook;
        const notebook = { ...opened.notebook, name: payload.name };
        yield* opened.records.put(Notebooks, notebook, payload.key);
        return notebook;
      }),
      Delete: Effect.fnUntraced(function* (payload) {
        const opened = yield* openNotebook(payload.id, "notebook.delete");
        const records = opened.records;

        yield* runtimes.remove(records, payload.key);
        yield* records.remove(Notebooks, payload.id, payload.key);
        yield* Effect.orDie(sql`INSERT INTO host_deleted_notebooks (id) VALUES (${payload.id})`);
        return yield* records.clear;
      }),
      Edit: Effect.fnUntraced(function* (payload) {
        const opened = yield* openNotebook(payload.id, "notebook.edit");
        const records = opened.records;
        const applied = yield* Document.apply(yield* readDocument(opened), payload.changes);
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
        const opened = yield* openNotebook(payload.id, "notebook.save");
        const records = opened.records;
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
          yield* storage.saveNotebook(opened.notebook, snapshot.events, {
            key: payload.key,
            decisions: payload.decisions,
          });
        }
        const document = { ...record, saved_etag: record.etag };
        if (record.etag !== record.saved_etag) yield* records.put(Documents, document, payload.key);
        return { document, cells: {} };
      }),
    });
    const client = yield* RpcTest.makeClient(Rpcs, {
      spanPrefix: "Notebook",
      disableFatalDefects: true,
    }).pipe(Effect.provideContext(Context.add(handlers, Once, once)));
    const host = Host.Service.of({
      registerProject: catalogWriter.registerProject,
      unregisterProject,
      registerNotebook,
      unregisterNotebook,
    });
    return Context.make(Client, client).pipe(Context.add(Host.Service, host));
  }),
);
