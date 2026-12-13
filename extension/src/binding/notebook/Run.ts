/**
 * Follows a notebook run and its executions.
 *
 * @module
 */
import * as S from "@marimo-team/host-protocol/Schemas";
import { Effect, Option, Schema, Stream } from "effect";

import * as Kernel from "../../host/notebook/Kernel.ts";

/** An execution and the results the host has published for it so far. */
export const ExecutionResult = Schema.Struct({
  /** The VS Code controller responsible for displaying this execution, if any. */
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

/** The current state of a run and the executions the host still retains. */
export interface Snapshot {
  readonly state: typeof S.Run.Type.state;
  /**
   * The run's executions, including those triggered by reactive updates.
   *
   * Use execution IDs to match results across snapshots.
   */
  readonly executions: readonly ExecutionResult[];
}

/** The snapshots for one submission, ending with its completed state. */
export type Changes = Stream.Stream<Snapshot, Kernel.Error>;

/** Waits for the completed snapshot, including failed and cancelled runs. */
export const completed = Effect.fn("Run.completed")(function* (
  changes: Changes,
) {
  const last = Option.getOrUndefined(yield* Stream.runLast(changes));
  if (last?.state.status !== "completed") {
    return yield* new Kernel.Error({
      message: "The stream ended before the run finished.",
    });
  }

  return { state: last.state, executions: last.executions };
});

/**
 * Finds the execution of the code submitted with `notebook.execute`.
 *
 * Scratch code can start other scratch executions in the same run.
 * Only the submitted execution has neither a cell nor a parent execution.
 */
export function scratchExecution(snapshot: Snapshot) {
  return snapshot.executions.find(
    ({ execution }) =>
      execution.cell_id === null && execution.caused_by_id === null,
  );
}
