/**
 * Follows a notebook run and its executions.
 *
 * @module
 */
import { Kernel, type Session } from "@marimo-team/host";
import { Effect, Option, Stream } from "effect";

/** Waits for the completed snapshot, including failed and cancelled runs. */
export const completed = Effect.fn("Run.completed")(function* (
  changes: Session.RunChanges,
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
export function scratchExecution(snapshot: Session.RunSnapshot) {
  return snapshot.executions.find(
    ({ execution }) =>
      execution.cell_id === null && execution.caused_by_id === null,
  );
}
