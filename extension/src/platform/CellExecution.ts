/**
 * Tracks a VS Code execution and its output slots across updates to one cell.
 *
 * @module
 */
import { Effect, Equivalence } from "effect";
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

/** Creates single-item outputs for independent slots in the notebook editor. */
export function makeOutputs(
  api: Pick<typeof vscode, "NotebookCellOutput" | "NotebookCellOutputItem">,
) {
  const Item = api.NotebookCellOutputItem;
  const output = (value: vscode.NotebookCellOutputItem) =>
    new api.NotebookCellOutput([value]);
  return {
    text: (value: string, mime?: string) => output(Item.text(value, mime)),
    json: (value: unknown, mime: string) => output(Item.json(value, mime)),
    binary: (value: Uint8Array, mime: string) => output(new Item(value, mime)),
    stdout: (value: string) => output(Item.stdout(value)),
    stderr: (value: string) => output(Item.stderr(value)),
    error: (error: Error) => output(Item.error(error)),
  };
}

export type Outputs = ReturnType<typeof makeOutputs>;

const sameOutputs = Equivalence.Array(
  Equivalence.strictEqual<vscode.NotebookCellOutput>(),
);

/** Keeps one VS Code task per cell and replaces it when the run ID changes. */
export function make(create: () => Task) {
  let executionId: string | undefined;
  let task: Task | undefined;
  let started = false;
  let rendered: readonly vscode.NotebookCellOutput[] | undefined;

  function finish(success?: boolean, time?: number) {
    const current = task;
    task = undefined;
    started = false;
    current?.end(success, time);
  }

  const end = Effect.sync(() => {
    executionId = undefined;
    finish();
  });

  // Keep stable slots so the webview can preserve their heights.
  const setOutputs = Effect.fnUntraced(function* (
    current: Task,
    next: readonly vscode.NotebookCellOutput[],
  ) {
    const slots = current.cell.outputs;
    if (slots.length !== rendered?.length || next.length < slots.length) {
      yield* Effect.tryPromise(() => current.replaceOutput(next));
    } else {
      for (const [index, slot] of slots.entries()) {
        if (rendered[index] !== next[index]) {
          yield* Effect.tryPromise(() =>
            current.replaceOutputItems(next[index].items, slot),
          );
        }
      }
      if (next.length > slots.length) {
        yield* Effect.tryPromise(() =>
          current.appendOutput(next.slice(slots.length)),
        );
      }
    }
    rendered = next;
  });

  const update = Effect.fn("CellExecution.update")(
    function* ({ id, state, outputs }: Update) {
      if (executionId !== id) {
        finish();
        executionId = id;
      } else if (!task && state.status === "completed") {
        // Late output needs a new task, but replaying the same result does not.
        if (!outputs || (rendered && sameOutputs(rendered, outputs))) return;
      }

      const current = (task ??= create());
      if (state.status !== "queued" && !started) {
        current.start(state.startedAt);
        started = true;
      }
      if (outputs) yield* setOutputs(current, outputs);
    },
    (effect, { state }) =>
      state.status === "completed"
        ? Effect.ensuring(
            effect,
            Effect.sync(() => finish(state.success, state.completedAt)),
          )
        : effect,
  );

  return { update, end };
}

export type Execution = ReturnType<typeof make>;
