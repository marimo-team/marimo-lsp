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
import { Schemas } from "@marimo-team/host-protocol";
import { Effect, Match } from "effect";
import { SqlClient } from "effect/sql";

import * as Records from "../Records.ts";
import type * as Runtimes from "../Runtimes/Rpcs.ts";
import type * as Storage from "../Storage.ts";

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

// Snapshots can list a running execution before the result it will replace.
// Only a completed execution of the same cell can be the previous result.
const putExecution = Effect.fnUntraced(function* (
  records: NotebookRecords,
  execution: typeof Schemas.Execution.Type,
) {
  const state = execution.state;
  if (execution.cell_id === null) {
    yield* records.put(Executions, execution);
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

  yield* records.put(Executions, execution);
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
    readonly stopping: boolean;
  },
) =>
  Match.value(options.event).pipe(
    Match.discriminatorsExhaustive("event")({
      run: ({ data }) => records.put(Runs, data.run),
      execution: ({ data }) => putExecution(records, data.execution),
      output: ({ data }) => records.put(Outputs, data.output),
      console: ({ data }) => records.put(Console, data.console),
      input: ({ data }) => {
        const input = data.input;

        if (options.stopping && input.status === "pending") {
          return records.put(Inputs, { ...input, status: "cancelled" as const });
        }

        return records.put(Inputs, input);
      },
      variable: ({ data }) => records.put(Variables, data.variable),
      "run.removed": ({ data }) => records.remove(Runs, data.id),
      "execution.removed": ({ data }) => records.remove(Executions, data.id),
      "console.removed": ({ data }) => records.remove(Console, data.id),
      "variable.removed": ({ data }) => records.remove(Variables, data.id),
    }),
    Effect.asVoid,
  );

/**
 * Removes one runtime's runs and executions before a new snapshot.
 *
 * Results from earlier runtimes and results without a runtime ID stay available.
 */
export const reset = Effect.fnUntraced(function* (records: NotebookRecords, runtimeId: RuntimeId) {
  const executions = yield* records.all(Executions);
  for (const execution of executions) {
    if (execution.runtime_id === runtimeId) {
      yield* records.remove(Executions, execution.id);
    }
  }

  const runs = yield* records.all(Runs);
  for (const run of runs) {
    if (run.runtime_id === runtimeId) {
      yield* records.remove(Runs, run.id);
    }
  }
});

/** Cancels pending prompts and leaves answered prompts unchanged. */
export const cancelPendingInputs = Effect.fnUntraced(function* (
  records: NotebookRecords,
  requestId?: string,
) {
  const inputs = yield* records.all(Inputs);
  for (const input of inputs) {
    if (input.status === "pending") {
      yield* records.put(Inputs, { ...input, status: "cancelled" as const }, requestId);
    }
  }
});

const startedAt = (state: typeof Schemas.RunState.Type | typeof Schemas.ExecutionState.Type) => {
  if (state.status === "queued") {
    return null;
  }

  return state.started_at;
};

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

    yield* records.put(Runs, {
      ...run,
      state: {
        status: "completed",
        started_at: startedAt(state),
        completed_at: end.ended_at,
        outcome: runOutcome,
      },
    });
  }
});
