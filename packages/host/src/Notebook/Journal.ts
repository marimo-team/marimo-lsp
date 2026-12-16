/**
 * Orders document edits and kernel notifications on the same SQLite stream.
 * @module
 *
 * Edits and kernel updates share a write lock. SQLite can release a connection
 * before its commit callbacks finish, so hold the lock through publication
 * to keep live events in the same order as records read back from SQLite.
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Layer, Semaphore } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as Readers from "../Readers.ts";
import * as Records from "../Records.ts";

export const Executions = Records.kind("execution", Schemas.Execution, {
  id: (execution) => execution.id,
  run: (execution) => execution.run_id ?? undefined,
});
export const Outputs = Records.kind("output", Schemas.Output, {
  id: (output) => output.id,
  owner: (output) => ({ kind: "execution", id: output.execution_id }),
});
export const ConsoleEntries = Records.kind("console", Schemas.Console, {
  id: (entry) => entry.id,
  owner: (entry) => ({ kind: "execution", id: entry.execution_id }),
});

type NotebookId = typeof Schemas.NotebookId.Type;
type StreamEvent = typeof Experimental.Notebook.StreamEvent.Type;

export const streamName = (id: NotebookId) => `notebook/${id}`;

/** Commits a batch of kernel records before publishing them to notebook readers. */
export type Write = (
  update: (records: Records.Interface<StreamEvent>) => Effect.Effect<void>,
) => Effect.Effect<void>;

/** Coordinates the two writers for a notebook's event stream. */
export interface Interface {
  readonly writeLock: Semaphore.Semaphore;
  readonly readers: Readers.Interface<StreamEvent>;
  /** Binds a writer to the database and stream for one notebook. */
  readonly makeWriter: (id: NotebookId) => Effect.Effect<Write>;
}

/** Shares one write lock and one set of readers across the host. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/host/Notebook/Journal",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const writeLock = yield* Semaphore.make(1);
    const readers = Readers.make<StreamEvent>();
    const random = yield* SecureRandom.SecureRandom;
    const makeWriter = Effect.fn("Journal.makeWriter")(function* (id: NotebookId) {
      const records = yield* Records.make(streamName(id), {
        events: Experimental.Notebook.StreamEvent,
        publish: readers.publish,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
      const write: Write = (update) =>
        writeLock.withPermit(Effect.orDie(sql.withTransaction(update(records))));
      return write;
    });
    return Service.of({ writeLock, readers, makeWriter });
  }),
);
