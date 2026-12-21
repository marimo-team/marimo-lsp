/**
 * Records runs, executions and their results in the notebook stream.
 * @module
 *
 * Readers can still find executions by run ID after the run is removed.
 * Removing an execution also removes its output, console entries, inputs
 * and variables.
 *
 * Call these functions inside the notebook's write transaction.
 */
import type * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Effect, Match, Option } from "effect";
import { SqlClient } from "effect/sql";

import * as Records from "../Records.ts";
import type * as Runtimes from "../Runtimes/Protocol.ts";
import type * as Storage from "../Storage.ts";
import * as Once from "./Once.ts";

type NotebookRecords = Records.Interface<Protocol.Notebook.StreamEvent>;
type RuntimeId = typeof Schemas.RuntimeId.Type;
type Item = Pick<typeof Schemas.Output.Type, "id" | "execution_id">;

const Runs = Records.kind("run", Schemas.Run, {
  id: (run) => run.id,
  run: (run) => run.id,
});
const Executions = Records.kind("execution", Schemas.Execution, {
  id: (execution) => execution.id,
  run: (execution) => execution.run_id ?? undefined,
});

const itemKeys = {
  id: (item: Item) => item.id,
  owner: (item: Item) => ({ kind: Executions.name, id: item.execution_id }),
};
const Outputs = Records.kind("output", Schemas.Output, itemKeys);
const Console = Records.kind("console", Schemas.Console, itemKeys);
const Inputs = Records.kind("input", Schemas.Input, itemKeys);
const Variables = Records.kind("variable", Schemas.Variable, itemKeys);

/** Indexes completed results by cell so a rerun only reads its own predecessor. */
export const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS host_results_by_cell
    ON host_records (stream, json_extract(body, '$.cell_id'))
    WHERE kind = 'execution'
      AND json_extract(body, '$.state.status') = 'completed'
  `;
}).pipe(Effect.orDie);

/** Restores saved executions before the outputs and console entries that refer to them. */
export const restore = Effect.fnUntraced(function* (
  records: NotebookRecords,
  contents: Storage.Contents,
) {
  const { executions = [], outputs = [], console: entries = [] } = contents;

  for (const execution of executions) {
    yield* records.put(Executions, execution);
  }

  for (const output of outputs) {
    yield* records.put(Outputs, output);
  }

  for (const entry of entries) {
    yield* records.put(Console, entry);
  }
});

/** Publishes a queued run with the key of the request that created it. */
export const begin = (records: NotebookRecords, run: typeof Schemas.Run.Type, key: string) =>
  records.put(Runs, run, key);

// An execution can outlive its run and still receive updates to its dependencies.
const requestForRun = Effect.fnUntraced(function* (
  records: NotebookRecords,
  run: typeof Schemas.RunId.Type | null,
  execution?: typeof Schemas.ExecutionId.Type,
) {
  if (run === null) {
    return undefined;
  }

  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ request_id: string | null }>`
    SELECT request_id
    FROM host_records
    WHERE stream = ${records.stream}
      AND (kind, id) IN (('run', ${run}), ('execution', ${execution ?? null}))
      AND request_id IS NOT NULL
    LIMIT 1
  `;
  return row?.request_id ?? undefined;
}, Effect.orDie);

const putRun = Effect.fnUntraced(function* (
  records: NotebookRecords,
  run: typeof Schemas.Run.Type,
) {
  const key = yield* requestForRun(records, run.id);
  yield* records.put(Runs, run, key);
  if (key !== undefined) {
    yield* Once.updateRun(key, run);
  }
});

// Snapshots can list a running execution before the result it will replace.
// Only a completed execution of the same cell can be the previous result.
const putExecution = Effect.fnUntraced(function* (
  records: NotebookRecords,
  execution: typeof Schemas.Execution.Type,
) {
  const state = execution.state;
  const key = yield* requestForRun(records, execution.run_id, execution.id);
  if (execution.cell_id === null) {
    yield* records.put(Executions, execution, key);
    return;
  }

  const sql = yield* SqlClient.SqlClient;
  const previous = yield* sql<{ id: string }>`
    SELECT id
    FROM host_records
    WHERE stream = ${records.stream}
      AND kind = 'execution'
      AND json_extract(body, '$.cell_id') = ${execution.cell_id}
      AND json_extract(body, '$.state.status') = 'completed'
      AND id != ${execution.id}
  `;

  for (const result of previous) {
    const variables = yield* records.all(Variables, { kind: Executions.name, id: result.id });
    for (const variable of variables) {
      yield* records.remove(Variables, variable.id);
    }
  }

  yield* records.put(Executions, execution, key);
  if (state.status !== "completed") {
    return;
  }

  if (state.outcome.kind === "skipped" && state.outcome.reason === "superseded") {
    yield* records.remove(Executions, execution.id);
    return;
  }

  for (const result of previous) {
    yield* records.remove(Executions, result.id);
  }
});

const applyRun = Effect.fnUntraced(function* (
  records: NotebookRecords,
  runtime: typeof Schemas.Runtime.Type,
  run: typeof Schemas.Run.Type,
) {
  const current = yield* records.get(Runs, run.id);
  if (Option.isNone(current)) {
    if (run.origin.kind === "runtime") {
      yield* records.put(Runs, {
        ...run,
        notebook_id: runtime.notebook_id,
        runtime_id: runtime.id,
      });
    }
    return;
  }

  const stored = current.value;
  if (stored.runtime_id !== runtime.id || stored.state.status === "completed") {
    return;
  }

  if (
    run.state.status === "completed" ||
    (stored.state.status === "queued" && run.state.status === "running")
  ) {
    yield* putRun(records, { ...stored, state: run.state });
  }
});

const removeCompleted = Effect.fnUntraced(function* <
  A extends typeof Schemas.Run.Type | typeof Schemas.Execution.Type,
>(records: NotebookRecords, kind: Records.Kind<A>, id: string, runtime: RuntimeId) {
  const current = yield* records.get(kind, id);
  if (
    Option.isSome(current) &&
    current.value.runtime_id === runtime &&
    current.value.state.status === "completed"
  ) {
    yield* records.remove(kind, id);
  }
});

/**
 * Applies one execution event using the notebook's own cursor and timestamp.
 *
 * Prompts that arrive during shutdown appear as cancelled because the
 * runtime can no longer accept replies.
 */
export const applyEvent = (
  records: NotebookRecords,
  options: {
    readonly event: Runtimes.ExecutionEvent;
    readonly cancelledBy: string | undefined;
    readonly requestId: string | undefined;
    readonly runtime: typeof Schemas.Runtime.Type;
  },
) =>
  Match.value(options.event).pipe(
    Match.discriminatorsExhaustive("event")({
      run: ({ data }) => applyRun(records, options.runtime, data.run),
      execution: ({ data }) => putExecution(records, data.execution),
      output: ({ data }) => records.put(Outputs, data.output),
      console: ({ data }) => records.put(Console, data.console),
      input: Effect.fnUntraced(function* ({ data }) {
        const input = data.input;
        const current = yield* records.get(Inputs, input.id);
        if (Option.isSome(current) && current.value.status !== "pending") {
          return;
        }

        if (options.runtime.state.status === "stopping" && input.status !== "answered") {
          yield* records.put(Inputs, { ...input, status: "cancelled" as const }, options.requestId);
          return;
        }

        if (input.status === "cancelled") {
          yield* records.put(Inputs, input, options.cancelledBy);
          return;
        }

        yield* records.put(Inputs, input);
      }),
      variable: ({ data }) => records.put(Variables, data.variable),
      "run.removed": ({ data }) => removeCompleted(records, Runs, data.id, options.runtime.id),
      "execution.removed": ({ data }) =>
        removeCompleted(records, Executions, data.id, options.runtime.id),
      "console.removed": ({ data }) => records.remove(Console, data.id),
      "variable.removed": ({ data }) => records.remove(Variables, data.id),
    }),
    Effect.asVoid,
  );

/** Looks up a run that can still receive a cancellation request. */
export const requireUnfinishedRun = Effect.fnUntraced(function* (
  records: NotebookRecords,
  id: typeof Schemas.RunId.Type,
) {
  const run = yield* records.get(Runs, id);
  if (Option.isNone(run)) {
    return yield* new Problems.NotFoundProblem({ detail: `Run ${id} was not found.` });
  }
  if (run.value.state.status === "completed") {
    return yield* new Problems.ConflictProblem({ detail: `Run ${id} has already completed.` });
  }

  return run.value;
});

/** Marks a pending input answered and identifies the runtime waiting for it. */
export const answerInput = Effect.fnUntraced(function* (
  records: NotebookRecords,
  id: typeof Schemas.ItemId.Type,
  key: string,
) {
  const input = yield* Effect.fromOption(
    yield* records.get(Inputs, id),
    () => new Problems.NotFoundProblem({ detail: `Input ${id} was not found.` }),
  );
  if (input.status !== "pending") {
    return yield* new Problems.ConflictProblem({ detail: `Input ${id} is ${input.status}.` });
  }

  const execution = Option.getOrThrow(yield* records.get(Executions, input.execution_id));
  if (execution.state.status !== "running" || execution.runtime_id === null) {
    return yield* new Problems.ConflictProblem({ detail: `Input ${id} is no longer active.` });
  }

  const answered = { ...input, status: "answered" } as const;
  yield* records.put(Inputs, answered, key);
  return { input: answered, runtime: execution.runtime_id };
});

/** Cancels pending prompts for one run or the entire notebook. */
export const cancelPendingInputs = Effect.fnUntraced(function* (
  records: NotebookRecords,
  requestId?: string,
  runId?: typeof Schemas.RunId.Type,
) {
  const inputs = yield* records.all(Inputs);
  for (const input of inputs) {
    if (input.status !== "pending") {
      continue;
    }
    if (runId !== undefined) {
      const execution = yield* records.get(Executions, input.execution_id);
      if (Option.getOrThrow(execution).run_id !== runId) {
        continue;
      }
    }

    yield* records.put(Inputs, { ...input, status: "cancelled" as const }, requestId);
  }
});

const startedAt = (state: typeof Schemas.RunState.Type | typeof Schemas.ExecutionState.Type) => {
  if (state.status === "queued") {
    return null;
  }
  return state.started_at;
};

const completeRun = (
  records: NotebookRecords,
  run: typeof Schemas.Run.Type,
  completedAt: typeof Schemas.Timestamp.Type,
  outcome: typeof Schemas.RunOutcome.Type,
) =>
  putRun(records, {
    ...run,
    state: {
      status: "completed",
      started_at: startedAt(run.state),
      completed_at: completedAt,
      outcome,
    },
  });

/** Fails a submission only while the host is still waiting for the run to start. */
export const reject = Effect.fnUntraced(function* (
  records: NotebookRecords,
  id: typeof Schemas.RunId.Type,
  message: string,
  completedAt: typeof Schemas.Timestamp.Type,
) {
  const current = yield* records.get(Runs, id);
  if (Option.isNone(current) || current.value.state.status !== "queued") {
    return;
  }

  yield* completeRun(records, current.value, completedAt, { kind: "failed", message });
});

/**
 * Closes pending inputs, executions and runs in that order.
 *
 * Call this before publishing the runtime's `ended` state. A requested stop
 * cancels unfinished work. An unexpected exit fails unfinished runs and
 * running executions, and cancels queued executions.
 */
export const settle = Effect.fn("Notebook.Executions.settle")(function* (
  records: NotebookRecords,
  options: {
    readonly runtimeId: RuntimeId;
    readonly end: typeof Schemas.RuntimeEnded.Type;
  },
) {
  yield* cancelPendingInputs(records);

  const { runtimeId, end } = options;
  const cancelled = { kind: "cancelled" } as const;
  let runOutcome: typeof Schemas.RunOutcome.Type = cancelled;
  let runningOutcome: typeof Schemas.ExecutionOutcome.Type = cancelled;

  if (end.outcome.kind === "failed") {
    const message = end.outcome.message ?? "The kernel exited.";
    runOutcome = { kind: "failed", message };
    runningOutcome = {
      kind: "failed",
      error: {
        kind: "internal",
        message,
        name: null,
        source: "marimo",
        severity: "error",
        traceback: null,
        range: null,
        related: [],
      },
    };
  }

  const executionOutcomes = { queued: cancelled, running: runningOutcome };
  const executions = yield* records.all(Executions);
  for (const execution of executions) {
    const state = execution.state;
    if (execution.runtime_id !== runtimeId || state.status === "completed") {
      continue;
    }

    yield* putExecution(records, {
      ...execution,
      state: {
        status: "completed",
        started_at: startedAt(state),
        completed_at: end.ended_at,
        depends_on: {},
        outcome: executionOutcomes[state.status],
      },
    });
  }

  const runs = yield* records.all(Runs);
  for (const run of runs) {
    const state = run.state;
    if (run.runtime_id !== runtimeId || state.status === "completed") {
      continue;
    }

    yield* completeRun(records, run, end.ended_at, runOutcome);
  }
});
