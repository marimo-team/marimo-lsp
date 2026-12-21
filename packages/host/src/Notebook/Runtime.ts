/**
 * Manages the runtime attached to each notebook.
 * @module
 */
import type * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import {
  Array,
  DateTime,
  Effect,
  Match,
  MutableHashMap,
  Option,
  Queue,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as Id from "../Id.ts";
import * as Records from "../Records.ts";
import * as Runtimes from "../Runtimes/Rpcs.ts";
import * as Executions from "./Executions.ts";

type RuntimeId = typeof Schemas.RuntimeId.Type;
type Runtime = typeof Schemas.Runtime.Type;
type Notebook = typeof Schemas.Notebook.Type;
type NotebookRecords = Records.Interface<Protocol.Notebook.StreamEvent>;
type RunId = typeof Schemas.RunId.Type;

type Submission = {
  readonly run: RunId;
  readonly send: Effect.Effect<void, Runtimes.Unavailable>;
};

type Rejected = {
  readonly _tag: "Rejected";
  readonly run: RunId;
  readonly message: string;
};

type Report = Runtimes.Report | Runtimes.Unavailable | Rejected;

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
  report: Report,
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
    "Runtimes.Unavailable": ({ message }) => ended({ kind: "failed", message }),
    Rejected: ({ run, message }) =>
      Effect.gen(function* () {
        if (!stopping) {
          yield* Executions.reject(records, run, message, yield* now);
        }
        return Option.none();
      }),
    Record: ({ event }) =>
      Effect.as(Executions.applyEvent(records, { event, runtime, requestId }), Option.none()),
  });
};

/**
 * Builds the runtime handlers and resumes subscriptions for active runtimes.
 *
 * Call the handlers inside the notebook's write transaction. Closing the
 * host scope fails unsent submissions and leaves work already sent to the
 * runtime for the next host to follow.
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

  const workers = MutableHashMap.empty<
    RuntimeId,
    {
      readonly stop: Effect.Effect<void>;
      readonly submissions: Queue.Queue<Submission>;
    }
  >();

  const getWorker = Effect.fnUntraced(function* (id: RuntimeId) {
    const worker = MutableHashMap.get(workers, id);
    if (Option.isNone(worker)) {
      return yield* new Problems.InternalProblem({
        detail: "Lost contact with the notebook's runtime.",
      });
    }
    return worker.value;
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
      followRuntime(runtime, backend.Start({ runtime: runtime.id, notebook })),
    );
  });

  // Readers see a batch only after every change in it has committed.
  const applyReports = Effect.fn("Notebook.applyReports")(
    function* (runtime: Runtime, reports: ReadonlyArray<Report>) {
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
  );

  const followRuntime = Effect.fnUntraced(function* (
    runtime: Runtime,
    startCommand: Effect.Effect<void, Runtimes.Unavailable>,
  ) {
    const id = runtime.id;
    const accepted = yield* Effect.cached(startCommand);
    const sendStop = accepted.pipe(
      Effect.matchEffect({
        onSuccess: () => backend.Stop({ runtime: id }),
        onFailure: () => Effect.void,
      }),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
    const submissions = yield* Queue.unbounded<Submission>();
    const stop = Effect.andThen(Queue.clear(submissions), sendStop);
    MutableHashMap.set(workers, id, { stop, submissions });

    const publish = (reports: ReadonlyArray<Report>) => applyReports(runtime, reports);
    const dispatch = Effect.forever(
      Effect.gen(function* () {
        const submission = yield* Queue.take(submissions);
        yield* Effect.catch(submission.send, ({ message }) =>
          Effect.uninterruptible(publish([{ _tag: "Rejected", run: submission.run, message }])),
        );
      }),
    );

    // A writer can hold the worker until its afterCommit callback enqueues the run.
    const detach = Effect.gen(function* () {
      yield* Semaphore.withPermit(options.writeLock)(
        Effect.sync(() => MutableHashMap.remove(workers, id)),
      );
      const unsent = yield* Queue.clear(submissions);
      if (unsent.length > 0) {
        yield* publish(
          unsent.map(({ run }): Rejected => ({
            _tag: "Rejected",
            run,
            message: "The host lost contact with the runtime before sending this run.",
          })),
        );
      }
    });

    const consumeReports = backend
      .Reports({ runtime: id })
      .pipe(
        Stream.onEnd(Effect.logError("Runtime report stream ended without Stopped or Exited")),
        Stream.takeUntil(isTerminal),
        Stream.runForEachArray(publish),
      );

    yield* accepted.pipe(
      Effect.matchEffect({
        onFailure: (error) => publish([error]),
        onSuccess: () => Effect.raceFirst(consumeReports, dispatch),
      }),
      Effect.catchCause((cause) => Effect.logError("Runtime worker failed", cause)),
      Effect.annotateLogs({ runtimeId: id }),
      Effect.ensuring(detach),
      Effect.forkIn(scope),
    );

    if (runtime.state.status === "stopping") {
      yield* sendStop;
    }
  });

  const stored = yield* Records.allInStreams(runtimeRecords, options.streamPrefix);
  for (const runtime of stored) {
    if (runtime.state.status === "ended") {
      continue;
    }

    yield* followRuntime(runtime, Effect.void);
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

  const submit = Effect.fn("Notebook.submit")(function* (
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
    const worker = yield* getWorker(runtime.id);
    const run = Schemas.Run.make({
      id: Schemas.RunId.make(yield* nextRunId),
      notebook_id: opened.notebook.id,
      runtime_id: runtime.id,
      origin: request.origin,
      created_at: yield* now,
      state: { status: "queued" },
    });
    yield* Executions.begin(opened.records, run, request.key);

    let send: Submission["send"];
    if ("cells" in request) {
      send = backend.Run({ runtime: runtime.id, run, cells: request.cells });
    } else {
      send = backend.Execute({ runtime: runtime.id, run });
    }
    yield* sql.afterCommit(Effect.asVoid(Queue.offer(worker.submissions, { run: run.id, send })));
    return run;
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

    const worker = yield* getWorker(runtime.id);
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

    yield* sql.afterCommit(worker.stop);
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

  return { start, stop, restart, requireReady, submit, remove };
});
