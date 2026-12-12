/**
 * Tracks a VS Code execution and its output slots across updates to one cell.
 *
 * @module
 */
import { Effect } from "effect";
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

/** Creates the VS Code task lazily and starts it only once, even across many output updates. */
export function make(create: () => Task) {
  let task: Task | undefined;
  let started = false;
  let rendered: readonly vscode.NotebookCellOutput[] | undefined;

  const end = (success?: boolean, time?: number) =>
    Effect.sync(() => {
      const current = task;
      task = undefined;
      started = false;
      current?.end(success, time);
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

  const update = Effect.fn("CellExecution.update")(function* (
    state: State,
    outputs?: readonly vscode.NotebookCellOutput[],
  ) {
    const current = (task ??= create());
    const apply = Effect.gen(function* () {
      if (state.status !== "queued" && !started) {
        current.start(state.startedAt);
        started = true;
      }
      if (outputs) yield* setOutputs(current, outputs);
    });
    if (state.status === "completed") {
      yield* apply.pipe(Effect.ensuring(end(state.success, state.completedAt)));
    } else {
      yield* apply;
    }
  });

  return {
    get active() {
      return task !== undefined;
    },
    update,
    end: end(),
  };
}

export type Execution = ReturnType<typeof make>;
