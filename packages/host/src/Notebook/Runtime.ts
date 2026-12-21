/**
 * Manages the runtime attached to each notebook.
 * @module
 */
import type * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Array, DateTime, Effect, Match, Option, Semaphore, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as Id from "../Id.ts";
import * as Records from "../Records.ts";
import * as Runtimes from "../Runtimes/Protocol.ts";
import * as Executions from "./Executions.ts";

type RuntimeId = typeof Schemas.RuntimeId.Type;
type Runtime = typeof Schemas.Runtime.Type;
type Notebook = typeof Schemas.Notebook.Type;
type NotebookRecords = Records.Interface<Protocol.Notebook.StreamEvent>;
type RunId = typeof Schemas.RunId.Type;

type RuntimeRequestRow = {
  readonly request_id: string;
  readonly replacement: string | null;
};

/** Pairs a notebook with its writable stream. */
export type OpenNotebook = {
  readonly notebook: Notebook;
  readonly records: NotebookRecords;
};

const isTerminal = Runtimes.Report.isAnyOf(["Stopped", "Exited"]);

const runtimeRecords = Records.kind("runtime", Schemas.Runtime, { id: (runtime) => runtime.id });

const now = Effect.map(DateTime.now, (time) => Schemas.Timestamp.make(DateTime.formatIso(time)));

/** Returns the notebook's current runtime, including its last runtime after it ends. */
export const getCurrent = (records: NotebookRecords) =>
  Effect.map(records.all(runtimeRecords), Array.head);

const requireLive = Effect.fnUntraced(function* (records: NotebookRecords) {
  const maybeRuntime = yield* getCurrent(records);
  if (Option.isNone(maybeRuntime) || maybeRuntime.value.state.status === "ended") {
    return yield* new Problems.NoRuntimeProblem({ detail: "Start the notebook's runtime first." });
  }

  return maybeRuntime.value;
});

const requireReady = Effect.fnUntraced(function* (opened: OpenNotebook) {
  const runtime = yield* requireLive(opened.records);
  if (runtime.state.status !== "ready") {
    return yield* new Problems.ConflictProblem({ detail: "The runtime is not ready." });
  }

  return runtime;
});

/** Writes execution events directly and returns any runtime update for the caller to publish. */
const applyReport = (
  records: NotebookRecords,
  runtime: Runtime,
  report: Runtimes.Report,
  requestId: string | undefined,
) => {
  const stopping = runtime.state.status === "stopping";

  const update = (state: typeof Schemas.RuntimeState.Type, version = runtime.marimo_version) =>
    Effect.succeedSome({ ...runtime, state, marimo_version: version });

  const ended = (outcome: typeof Schemas.RuntimeOutcome.Type) =>
    Effect.gen(function* () {
      const endedAt = yield* now;

      return yield* update({ status: "ended", ended_at: endedAt, outcome });
    });

  return Match.valueTags(report, {
    Starting: ({ message }) => {
      if (runtime.state.status !== "starting") {
        return Effect.succeedNone;
      }

      return update({ status: "starting", message });
    },
    Ready: ({ marimoVersion }) => {
      if (stopping) {
        return Effect.succeedNone;
      }

      return update({ status: "ready" }, marimoVersion);
    },
    Stopped: () => ended({ kind: "stopped" }),
    Exited: ({ message }) => {
      // A kernel that exits during a requested shutdown counts as stopped.
      if (stopping) {
        return ended({ kind: "stopped" });
      }

      return ended({ kind: "failed", message });
    },
    Rejected: ({ run, message }) =>
      Effect.gen(function* () {
        if (!stopping) {
          yield* Executions.reject(records, run, message, yield* now);
        }
        return Option.none();
      }),
    Record: ({ event, cancelledBy }) =>
      Effect.as(
        Executions.applyEvent(records, { event, runtime, requestId, cancelledBy }),
        Option.none(),
      ),
  });
};

/**
 * Builds the runtime handlers and resumes subscriptions for active runtimes.
 *
 * Call the handlers inside the notebook's write transaction. Commands pass
 * to the backend in commit order before the host releases its write lock.
 */
export const make = Effect.fnUntraced(function* (options: {
  readonly streamPrefix: string;
  readonly recordsFor: (id: typeof Schemas.NotebookId.Type) => Effect.Effect<NotebookRecords>;
  readonly notebooks: Records.Kind<Notebook>;
  readonly writeLock: Semaphore.Semaphore;
}) {
  const backend = yield* Runtimes.Service;
  const scope = yield* Effect.scope;
  const client = yield* SqlClient.SqlClient;
  const sql = client.withoutTransforms();
  const random = yield* SecureRandom.SecureRandom;
  const nextRunId = Effect.provideService(Id.make("run"), SecureRandom.SecureRandom, random);
  const nextRuntimeId = Effect.provideService(Id.make("rt"), SecureRandom.SecureRandom, random);

  yield* Effect.orDie(sql`
    CREATE TABLE IF NOT EXISTS host_runtime_requests (
      runtime TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      replacement TEXT
    )
  `);

  const makeRuntime = Effect.fnUntraced(function* (notebook: Notebook) {
    const id = yield* nextRuntimeId;
    const createdAt = yield* now;

    return Schemas.Runtime.make({
      id: Schemas.RuntimeId.make(id),
      notebook_id: notebook.id,
      created_at: createdAt,
      marimo_version: null,
      state: { status: "starting", message: null },
    });
  });

  const subscriptions = new Set<RuntimeId>();

  const submit = Effect.fnUntraced(function* (command: Runtimes.Command) {
    if (!subscriptions.has(command.runtime)) {
      return yield* new Problems.InternalProblem({
        detail: "Lost contact with the notebook's runtime.",
      });
    }
    return yield* sql.afterCommit(backend.submit(command));
  });

  const attach = Effect.fnUntraced(function* (
    { notebook, records }: OpenNotebook,
    request: {
      readonly runtime: Runtime;
      readonly key: string;
    },
  ): Effect.fn.Return<void> {
    const { runtime, key } = request;

    yield* Effect.orDie(sql`
      INSERT INTO host_runtime_requests (runtime, request_id)
      VALUES (${runtime.id}, ${key})
    `);
    yield* records.put(runtimeRecords, runtime, key);
    yield* sql.afterCommit(
      Effect.andThen(
        backend.submit({
          _tag: "Start",
          runtime: runtime.id,
          notebook,
        }),
        followRuntime(runtime),
      ),
    );
  });

  // Readers see a batch only after every change in it has committed.
  const applyReports = Effect.fn("Notebook.applyReports")(
    function* (runtime: Runtime, reports: ReadonlyArray<Runtimes.Report>) {
      const id = runtime.notebook_id;
      const records = yield* options.recordsFor(id);
      const maybeRuntime = yield* records.get(runtimeRecords, runtime.id);
      if (Option.isNone(maybeRuntime) || maybeRuntime.value.state.status === "ended") {
        return;
      }

      let active = maybeRuntime.value;
      let request: RuntimeRequestRow | undefined;
      if (active.state.status !== "ready") {
        const requests = yield* sql<RuntimeRequestRow>`
          SELECT request_id, replacement
          FROM host_runtime_requests
          WHERE runtime = ${runtime.id}
        `;
        request = requests[0];
      }

      for (const report of reports) {
        const requestId = request?.request_id;
        const maybeNextRuntime = yield* applyReport(records, active, report, requestId);
        if (Option.isNone(maybeNextRuntime)) {
          continue;
        }

        active = maybeNextRuntime.value;
        if (active.state.status === "ended") {
          yield* Executions.settle(records, { runtimeId: active.id, end: active.state });
        }

        yield* records.put(runtimeRecords, active, requestId);
        if (!request || active.state.status === "starting") {
          continue;
        }

        yield* sql`DELETE FROM host_runtime_requests WHERE runtime = ${runtime.id}`;
        if (active.state.status !== "ended" || !request.replacement) {
          request = undefined;
          continue;
        }

        const replacement = yield* runtimeRecords.decode(request.replacement);
        const maybeNotebook = yield* records.get(options.notebooks, id);
        const notebook = yield* Effect.fromOption(maybeNotebook);

        yield* records.remove(runtimeRecords, active.id, request.request_id);
        yield* attach({ notebook, records }, { runtime: replacement, key: request.request_id });
        break;
      }
    },
    Effect.provideService(SqlClient.SqlClient, sql),
    sql.withTransaction,
    Semaphore.withPermit(options.writeLock),
    Effect.orDie,
    // The backend may not replay this batch. Finish the transaction before detaching.
    Effect.uninterruptible,
  );

  const followRuntime = Effect.fnUntraced(function* (runtime: Runtime) {
    const id = runtime.id;
    subscriptions.add(id);
    yield* backend.reports(id).pipe(
      Stream.onEnd(Effect.logError("Runtime report stream ended without Stopped or Exited")),
      Stream.takeUntil(isTerminal),
      Stream.runForEachArray((reports) => applyReports(runtime, reports)),
      Effect.catchCause((cause) => Effect.logError("Runtime report stream failed", cause)),
      Effect.annotateLogs({ runtimeId: id }),
      Effect.ensuring(Effect.sync(() => subscriptions.delete(id))),
      Effect.forkIn(scope),
    );
  });

  const stored = yield* Records.allInStreams(runtimeRecords, options.streamPrefix);
  for (const runtime of stored) {
    if (runtime.state.status === "ended") {
      continue;
    }

    yield* followRuntime(runtime);
    if (runtime.state.status === "stopping") {
      yield* backend.submit({ _tag: "Stop", runtime: runtime.id });
    }
  }

  const start = Effect.fn("Notebook.start")(function* (opened: OpenNotebook, key: string) {
    const maybePrevious = yield* getCurrent(opened.records);
    if (Option.isSome(maybePrevious)) {
      const previous = maybePrevious.value;
      if (previous.state.status !== "ended") {
        return { runtime: previous, started: false };
      }

      yield* opened.records.remove(runtimeRecords, previous.id, key);
    }

    const runtime = yield* makeRuntime(opened.notebook);
    yield* attach(opened, { runtime, key });

    return { runtime, started: true };
  });

  const submitRun = Effect.fn("Notebook.submitRun")(function* (
    opened: OpenNotebook,
    runtime: Runtime,
    request:
      | {
          readonly key: string;
          readonly origin: typeof Schemas.RunCodeOrigin.Type;
        }
      | {
          readonly key: string;
          readonly origin: typeof Schemas.RunCellsOrigin.Type;
          readonly cells: ReadonlyArray<typeof Schemas.Cell.Type>;
        },
  ) {
    const run = Schemas.Run.make({
      id: Schemas.RunId.make(yield* nextRunId),
      notebook_id: opened.notebook.id,
      runtime_id: runtime.id,
      origin: request.origin,
      created_at: yield* now,
      state: { status: "queued" },
    });
    yield* Executions.begin(opened.records, run, request.key);

    if ("cells" in request) {
      yield* submit({
        _tag: "Run",
        runtime: runtime.id,
        run,
        cells: request.cells,
      });
    } else {
      yield* submit({
        _tag: "Execute",
        runtime: runtime.id,
        run,
      });
    }
    return run;
  });

  const cancel = Effect.fn("Notebook.cancel")(function* (
    { records }: OpenNotebook,
    id: RunId,
    key: string,
  ) {
    const run = yield* Executions.requireUnfinishedRun(records, id);
    yield* Executions.cancelPendingInputs(records, key, id);
    yield* submit({
      _tag: "Cancel",
      runtime: run.runtime_id,
      run: id,
      requestId: key,
    });
    return { run };
  });

  const interrupt = Effect.fn("Notebook.interrupt")(function* (opened: OpenNotebook, key: string) {
    const runtime = yield* requireReady(opened);
    yield* Executions.cancelPendingInputs(opened.records, key);
    yield* submit({
      _tag: "Interrupt",
      runtime: runtime.id,
      requestId: key,
    });
    return runtime;
  });

  const reply = Effect.fn("Notebook.reply")(function* (
    { records }: OpenNotebook,
    request: {
      readonly input: typeof Schemas.ItemId.Type;
      readonly value: string;
      readonly key: string;
    },
  ) {
    const answer = yield* Executions.answerInput(records, request.input, request.key);
    yield* submit({
      _tag: "Reply",
      runtime: answer.runtime,
      input: request.input,
      value: request.value,
    });
    return answer.input;
  });

  const requestStop = Effect.fnUntraced(function* (
    records: NotebookRecords,
    request: {
      readonly runtime: Runtime;
      readonly key: string;
      readonly replacement?: Runtime;
    },
  ) {
    const { runtime, key, replacement } = request;

    let encodedReplacement: string | null = null;
    if (replacement) {
      encodedReplacement = yield* runtimeRecords.encode(replacement);
    }

    yield* Effect.orDie(sql`
      INSERT OR REPLACE INTO host_runtime_requests (runtime, request_id, replacement)
      VALUES (${runtime.id}, ${key}, ${encodedReplacement})
    `);
    if (runtime.state.status === "stopping") {
      return runtime;
    }

    yield* submit({ _tag: "Stop", runtime: runtime.id });
    const stopping: Runtime = { ...runtime, state: { status: "stopping" } };
    yield* records.put(runtimeRecords, stopping, key);
    yield* Executions.cancelPendingInputs(records, key);

    return stopping;
  });

  const stop = Effect.fn("Notebook.stop")(function* ({ records }: OpenNotebook, key: string) {
    const runtime = yield* requireLive(records);
    return yield* requestStop(records, { runtime, key });
  });

  const restart = Effect.fn("Notebook.restart")(function* (opened: OpenNotebook, key: string) {
    const runtime = yield* requireReady(opened);

    const replacement = yield* makeRuntime(opened.notebook);
    yield* requestStop(opened.records, { runtime, key, replacement });

    return replacement;
  });

  const remove = Effect.fnUntraced(function* (records: NotebookRecords, key: string) {
    const maybeRuntime = yield* getCurrent(records);
    if (Option.isNone(maybeRuntime)) {
      return false;
    }
    if (maybeRuntime.value.state.status !== "ended") {
      return yield* new Problems.ConflictProblem({
        detail: "Stop the notebook's runtime before deleting it.",
      });
    }

    return yield* records.remove(runtimeRecords, maybeRuntime.value.id, key);
  });

  return {
    start,
    stop,
    restart,
    requireReady,
    submitRun,
    cancel,
    interrupt,
    reply,
    remove,
  };
});
