/**
 * Tracks a VS Code execution and its output slots across updates to one cell.
 *
 * @module
 */
import { type Cause, Effect, Equivalence } from "effect";
import type * as vscode from "vscode";

type Task = Pick<
  vscode.NotebookCellExecution,
  | "cell"
  | "start"
  | "end"
  | "replaceOutput"
  | "replaceOutputItems"
  | "appendOutput"
>;

export type State =
  | { readonly status: "queued" }
  | { readonly status: "running"; readonly startedAt?: number }
  | {
      readonly status: "completed";
      readonly startedAt?: number;
      readonly success?: boolean;
      readonly completedAt?: number;
    };

interface Update {
  readonly id: string;
  readonly state: State;
  /** Omit to keep the current outputs. An empty array clears them. */
  readonly outputs?: readonly vscode.NotebookCellOutput[];
}

export interface Interface {
  /** Applies a run update, ending the previous task if the run ID changed. */
  readonly update: (update: Update) => Effect.Effect<void, Cause.UnknownError>;
  /** Ends any active task and forgets the current run. */
  readonly end: Effect.Effect<void>;
}

const sameOutputs = Equivalence.Array(
  Equivalence.strictEqual<vscode.NotebookCellOutput>(),
);

/** Keeps one VS Code task per cell and replaces it when the run ID changes. */
export function make(createTask: () => Task): Interface {
  let executionId: string | undefined;
  let task: Task | undefined;
  let started = false;
  let rendered: readonly vscode.NotebookCellOutput[] | undefined;

  function finishTask(success?: boolean, time?: number) {
    const current = task;
    task = undefined;
    started = false;
    current?.end(success, time);
  }

  const end = Effect.sync(() => {
    executionId = undefined;
    finishTask();
  });

  const setOutputs = Effect.fnUntraced(function* (
    current: Task,
    next: readonly vscode.NotebookCellOutput[],
  ) {
    const slots = current.cell.outputs;
    // Replace everything on the first render, if the editor changed the slot
    // count, or if we need to remove old outputs.
    if (slots.length !== rendered?.length || next.length < slots.length) {
      yield* Effect.tryPromise(() => current.replaceOutput(next));
      return;
    }

    // Reuse existing slots so the webview can preserve their heights.
    for (const [index, slot] of slots.entries()) {
      if (rendered[index] === next[index]) {
        continue;
      }
      yield* Effect.tryPromise(() =>
        current.replaceOutputItems(next[index].items, slot),
      );
    }

    if (next.length > slots.length) {
      const added = next.slice(slots.length);
      yield* Effect.tryPromise(() => current.appendOutput(added));
    }
  });

  const update = Effect.fn("CellExecution.update")(
    function* ({ id, state, outputs }: Update) {
      if (executionId !== id) {
        finishTask();
        executionId = id;
      } else if (!task && state.status === "completed") {
        // Only reopen a completed run if new output arrived.
        if (!outputs || (rendered && sameOutputs(rendered, outputs))) {
          return;
        }
      }

      if (!task) {
        task = createTask();
      }
      if (!started && state.status !== "queued") {
        task.start(state.startedAt);
        started = true;
      }

      if (outputs) {
        yield* setOutputs(task, outputs);
        rendered = outputs;
      }
    },
    (effect, { state }) => {
      if (state.status !== "completed") {
        return effect;
      }
      // End the task even if writing the last output fails.
      return Effect.ensuring(
        effect,
        Effect.sync(() => finishTask(state.success, state.completedAt)),
      );
    },
  );

  return { update, end };
}
