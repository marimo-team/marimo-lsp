/**
 * Joins kernel notifications by execution ID and publishes the resulting records.
 * @module
 */
import * as S from "@marimo-team/host-protocol/Schemas";
import { Effect, HashMap, Option, Schema } from "effect";

import * as Kernel from "./Kernel.ts";
import * as Journal from "./Notebook/Journal.ts";
import * as Records from "./Records.ts";
import type { WidgetEvent } from "./Widgets.ts";
import * as WidgetState from "./WidgetState.ts";

type CellId = typeof S.CellId.Type;
type ExecutionId = typeof S.ExecutionId.Type;

/** An execution and the results the host has published for it so far. */
export const ExecutionResult = Schema.Struct({
  /** The controller responsible for displaying this execution, if any. */
  controllerId: Schema.optional(Schema.String),
  execution: S.Execution,
  /**
   * The latest output published for this execution.
   *
   * An absent output leaves the display unchanged. An output with `media: null`
   * clears it.
   */
  output: Schema.optional(S.Output),
  consoles: Schema.HashMap(S.ItemId, S.Console),
});
export type ExecutionResult = typeof ExecutionResult.Type;

// Output and console entries can arrive before their execution.
const ExecutionRecords = Schema.Struct({
  ...ExecutionResult.fields,
  execution: Schema.optional(S.Execution),
});
type ExecutionRecords = typeof ExecutionRecords.Type;

/** Narrows a group of records once its execution has arrived. */
export function hasExecution(records: ExecutionRecords): records is ExecutionResult {
  return records.execution !== undefined;
}

const Results = Schema.HashMap(S.CellId, Schema.Array(ExecutionResult));
type Results = typeof Results.Type;

/** Tracks live kernel records separately from results retained across connections. */
export const Model = Schema.Struct({
  /** The runtime most recently reported by the kernel, if one is available. */
  runtime: Schema.Option(S.Runtime),
  /** Widget models, values, and messages to replay when another editor opens. */
  widgets: WidgetState.State,
  /** Run receipts and their latest status, keyed by run ID. */
  runs: Schema.HashMap(S.RunId, S.Run),
  /** Execution, output, and console records grouped by execution ID. Output can arrive first. */
  recordsByExecution: Schema.HashMap(S.ExecutionId, ExecutionRecords),
  /** Execution IDs in the order their execution records first arrived for each cell. */
  executionsByCell: Schema.HashMap(S.CellId, Schema.Array(S.ExecutionId)),
  /** Maps a console entry ID to the execution that owns it, so a removal needs only the entry ID. */
  consoleOwners: Schema.HashMap(S.ItemId, S.ExecutionId),
  /** Results keyed by cell ID. A queued rerun can appear alongside the previous execution's output. */
  results: Results,
  /**
   * Completed results kept when the kernel exits or is replaced.
   *
   * These entries remain visible in `results` until the cell is removed or a
   * new execution finishes. A rerun skipped because another run superseded it
   * leaves the previous result in place.
   */
  retained: Results,
});
export type Model = typeof Model.Type;

const emptyKernelState: Omit<Model, "retained"> = {
  runtime: Option.none(),
  widgets: WidgetState.empty,
  runs: HashMap.empty(),
  recordsByExecution: HashMap.empty(),
  executionsByCell: HashMap.empty(),
  consoleOwners: HashMap.empty(),
  results: HashMap.empty(),
};

/**
 * Returns whether a result can remain on screen after the kernel exits.
 *
 * A completed execution can supply the result unless another run superseded it.
 */
export function canRetainResult({ execution }: ExecutionResult) {
  const { state } = execution;
  return (
    state.status === "completed" &&
    !(state.outcome.kind === "skipped" && state.outcome.reason === "superseded")
  );
}

function collectRetainedResults(results: Results) {
  let kept: Results = HashMap.empty();
  for (const [cell, entries] of results) {
    const completed = entries.every(canRetainResult) ? entries : entries.filter(canRetainResult);
    if (completed.length) {
      kept = HashMap.set(kept, cell, completed);
    }
  }
  return kept;
}

/** Applies one kernel notification and publishes any widget changes it causes. */
export function apply(
  model: Model,
  event: Kernel.Event,
  controllerId: string | undefined,
  publish: (event: WidgetEvent) => void,
): Model {
  function clearWidgets() {
    for (const removal of WidgetState.clear(model.widgets)) {
      publish(removal);
    }
    return WidgetState.empty;
  }

  const recordsForExecution = (id: ExecutionId): ExecutionRecords =>
    Option.getOrElse(HashMap.get(model.recordsByExecution, id), () => ({
      consoles: HashMap.empty(),
    }));

  // A queued rerun and its predecessor's output can both belong to the same cell.
  function resultsForCell(
    id: CellId | null | undefined,
    recordsByExecution: Model["recordsByExecution"],
    executionsByCell = model.executionsByCell,
  ): Pick<Model, "results" | "retained"> {
    const { results, retained } = model;
    if (id == null) {
      return { results, retained };
    }

    const active = Option.getOrElse(HashMap.get(executionsByCell, id), () => [])
      .map((execution) => HashMap.getUnsafe(recordsByExecution, execution))
      .filter(hasExecution);
    const saved = HashMap.get(retained, id);
    const keep = Option.isSome(saved) && !active.some(canRetainResult);
    let entries: readonly ExecutionResult[] = active;
    if (keep) {
      entries = active.length ? [...saved.value, ...active] : saved.value;
    }
    return {
      retained: keep ? retained : HashMap.remove(retained, id),
      results: entries.length ? HashMap.set(results, id, entries) : HashMap.remove(results, id),
    };
  }

  return Kernel.Event.$match(event, {
    Exited: () => {
      const saved = collectRetainedResults(model.results);
      return {
        ...model,
        ...emptyKernelState,
        widgets: clearWidgets(),
        retained: saved,
        results: saved,
      };
    },
    Widget: ({ widget }) => {
      publish(widget);
      return { ...model, widgets: WidgetState.apply(model.widgets, widget) };
    },
    Reset: () => ({
      ...model,
      ...emptyKernelState,
      widgets: clearWidgets(),
      results: model.retained,
    }),
    Runtime: ({ runtime }) => ({
      ...model,
      runtime: Option.some(runtime),
      widgets:
        runtime.state.status === "ended" ||
        Option.exists(model.runtime, (current) => current.id !== runtime.id)
          ? clearWidgets()
          : model.widgets,
    }),
    RuntimeRemoved: ({ id }) =>
      Option.exists(model.runtime, (runtime) => runtime.id === id)
        ? {
            ...model,
            runtime: Option.none<typeof S.Runtime.Type>(),
            widgets: clearWidgets(),
          }
        : model,
    Run: ({ run }) => ({
      ...model,
      runs: HashMap.set(model.runs, run.id, run),
    }),
    RunRemoved: ({ id }) => ({
      ...model,
      runs: HashMap.remove(model.runs, id),
    }),
    Execution: ({ execution }) => {
      const { cell_id, id } = execution;
      const group = recordsForExecution(id);
      const recordsByExecution = HashMap.set(model.recordsByExecution, id, {
        ...group,
        controllerId,
        // Later notifications may arrive after another revision was submitted.
        execution: group.execution
          ? { ...execution, code_fingerprint: group.execution.code_fingerprint }
          : execution,
      });
      const executionsByCell =
        cell_id && !group.execution
          ? HashMap.set(model.executionsByCell, cell_id, [
              ...Option.getOrElse(HashMap.get(model.executionsByCell, cell_id), () => []),
              id,
            ])
          : model.executionsByCell;
      return {
        ...model,
        recordsByExecution,
        executionsByCell,
        ...resultsForCell(cell_id, recordsByExecution, executionsByCell),
      };
    },
    ExecutionRemoved: ({ id }) => {
      const previous = HashMap.get(model.recordsByExecution, id);
      if (Option.isNone(previous)) {
        return model;
      }

      const group = previous.value;
      const cell = group.execution?.cell_id;
      let executionsByCell = model.executionsByCell;
      if (cell != null) {
        const remaining = HashMap.getUnsafe(executionsByCell, cell).filter(
          (executionId) => executionId !== id,
        );
        executionsByCell = remaining.length
          ? HashMap.set(executionsByCell, cell, remaining)
          : HashMap.remove(executionsByCell, cell);
      }
      const recordsByExecution = HashMap.remove(model.recordsByExecution, id);
      return {
        ...model,
        recordsByExecution,
        executionsByCell,
        consoleOwners: HashMap.removeMany(model.consoleOwners, HashMap.keys(group.consoles)),
        ...resultsForCell(cell, recordsByExecution, executionsByCell),
      };
    },
    Output: ({ output }) => {
      const group = recordsForExecution(output.execution_id);
      const recordsByExecution = HashMap.set(model.recordsByExecution, output.execution_id, {
        ...group,
        output,
      });
      return {
        ...model,
        recordsByExecution,
        ...resultsForCell(group.execution?.cell_id, recordsByExecution),
      };
    },
    Console: ({ console: entry }) => {
      const group = recordsForExecution(entry.execution_id);
      const recordsByExecution = HashMap.set(model.recordsByExecution, entry.execution_id, {
        ...group,
        consoles: HashMap.set(group.consoles, entry.id, entry),
      });
      return {
        ...model,
        recordsByExecution,
        consoleOwners: HashMap.set(model.consoleOwners, entry.id, entry.execution_id),
        ...resultsForCell(group.execution?.cell_id, recordsByExecution),
      };
    },
    ConsoleRemoved: ({ id }) => {
      const owner = HashMap.get(model.consoleOwners, id);
      if (Option.isNone(owner)) {
        return model;
      }

      const group = recordsForExecution(owner.value);
      const recordsByExecution = HashMap.set(model.recordsByExecution, owner.value, {
        ...group,
        consoles: HashMap.remove(group.consoles, id),
      });
      return {
        ...model,
        recordsByExecution,
        consoleOwners: HashMap.remove(model.consoleOwners, id),
        ...resultsForCell(group.execution?.cell_id, recordsByExecution),
      };
    },
  });
}

export const empty: Model = { ...emptyKernelState, retained: HashMap.empty() };

const runtimes = Records.kind("runtime", S.Runtime, { id: (runtime) => runtime.id });
const runs = Records.kind("run", S.Run, { id: (run) => run.id, run: (run) => run.id });

function executions(model: Model) {
  const entries = new Map<ExecutionId, ExecutionResult>();
  for (const results of HashMap.values(model.retained)) {
    for (const result of results) entries.set(result.execution.id, result);
  }
  for (const entry of HashMap.values(model.recordsByExecution)) {
    if (hasExecution(entry)) entries.set(entry.execution.id, entry);
  }
  return entries;
}

/**
 * Publishes the changes from a complete batch of kernel events.
 *
 * A reconnect can reset and replay the same records. Write only the final
 * differences, with executions before their output and run completion last.
 */
export const persist = (write: Journal.Write, before: Model, after: Model) =>
  write(
    Effect.fnUntraced(function* (records) {
      const oldRuntime = Option.getOrUndefined(before.runtime);
      const runtime = Option.getOrUndefined(after.runtime);
      if (oldRuntime && oldRuntime.id !== runtime?.id)
        yield* records.remove(runtimes, oldRuntime.id);
      if (runtime && runtime !== oldRuntime) yield* records.put(runtimes, runtime);
      const previous = executions(before);
      const current = executions(after);
      for (const id of previous.keys()) {
        if (!current.has(id)) yield* records.remove(Journal.Executions, id);
      }
      for (const [id, entry] of current) {
        const old = previous.get(id);
        if (entry === old) continue;
        if (entry.execution !== old?.execution)
          yield* records.put(Journal.Executions, entry.execution);
        if (entry.output && entry.output !== old?.output)
          yield* records.put(Journal.Outputs, entry.output);
        if (entry.consoles === old?.consoles) continue;
        if (old) {
          for (const key of HashMap.keys(old.consoles)) {
            if (!HashMap.has(entry.consoles, key))
              yield* records.remove(Journal.ConsoleEntries, key);
          }
        }
        for (const [key, item] of entry.consoles) {
          if (!old || Option.getOrUndefined(HashMap.get(old.consoles, key)) !== item)
            yield* records.put(Journal.ConsoleEntries, item);
        }
      }
      for (const key of HashMap.keys(before.runs)) {
        if (!HashMap.has(after.runs, key)) yield* records.remove(runs, key);
      }
      for (const [key, run] of after.runs) {
        if (Option.getOrUndefined(HashMap.get(before.runs, key)) !== run)
          yield* records.put(runs, run);
      }
    }),
  );
