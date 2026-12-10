/**
 * Displays each cell's execution results in VS Code.
 *
 * @module
 *
 * A queued rerun keeps the previous result visible until the new execution
 * starts. Cells without executions keep their existing previews.
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, HashMap, Option, Stream } from "effect";
import type * as vscode from "vscode";

import type * as VsCode from "../../platform/VsCode.ts";
import * as Notebook from "./Notebook.ts";

type Media = typeof Schemas.Media.Type;
const tracebackMime = "application/vnd.marimo+traceback";

interface Display {
  results?: readonly Notebook.CellResult[];
  active?: string;
  painted?: Notebook.CellResult;
  task?: vscode.NotebookCellExecution;
  started?: boolean;
  outputs?: readonly vscode.NotebookCellOutput[];
}

function mediaItem(code: VsCode.Interface, { mimetype, data }: Media) {
  const base64 = /^data:[^,]*;base64,/.exec(data);
  const binary =
    (/^(image|audio|video)\//.test(mimetype) && mimetype !== "image/svg+xml") ||
    mimetype === "application/pdf";
  if (binary || (mimetype === "image/svg+xml" && base64)) {
    return new code.NotebookCellOutputItem(
      Buffer.from(data.slice(base64?.[0].length ?? 0), "base64"),
      mimetype,
    );
  }
  // marimo sends its syntax-highlighted console tracebacks with a private MIME type.
  return code.NotebookCellOutputItem.text(
    data,
    mimetype === tracebackMime ? "text/html" : mimetype,
  );
}

function outputs(
  code: VsCode.Interface,
  result: Notebook.CellResult,
  cache: WeakMap<object, vscode.NotebookCellOutput>,
) {
  // Keep the same VS Code output for an unchanged host record. A console append
  // then touches just the new slot, even for a long-running execution.
  function render(record: object, item: () => vscode.NotebookCellOutputItem) {
    const previous = cache.get(record);
    if (previous) return previous;
    const output = new code.NotebookCellOutput([item()]);
    cache.set(record, output);
    return output;
  }
  const entries = Array.from(HashMap.values(result.consoles)).sort(
    (a, b) => a.seq - b.seq,
  );
  const items = entries.map((entry) =>
    render(entry, () => {
      const { content } = entry;
      return content.kind === "media"
        ? mediaItem(code, content.media)
        : code.NotebookCellOutputItem[content.stream](content.text);
    }),
  );
  const media = Option.flatMapNullishOr(result.output, ({ media }) => media);
  if (Option.isSome(media))
    items.push(render(media.value, () => mediaItem(code, media.value)));
  const state = result.execution.value.state;
  if (state.status !== "completed") return items;
  const { outcome } = state;
  if (outcome.kind === "failed") {
    // marimo reports the cell's own exception both in the console and in its outcome.
    if (
      outcome.error.kind === "exception" &&
      outcome.error.related.length === 0 &&
      entries.some(
        ({ content }) =>
          content.kind === "media" && content.media.mimetype === tracebackMime,
      )
    )
      return items;
    const { name, message, traceback } = outcome.error;
    const error = new Error(message);
    error.name = name ?? "Error";
    error.stack = traceback?.mimetype === "text/plain" ? traceback.data : "";
    items.push(
      new code.NotebookCellOutput([
        traceback && traceback.mimetype !== "text/plain"
          ? mediaItem(code, traceback)
          : code.NotebookCellOutputItem.error(error),
      ]),
    );
  } else if (outcome.kind === "skipped") {
    items.push(
      new code.NotebookCellOutput([
        code.NotebookCellOutputItem.text(outcome.message),
      ]),
    );
  }
  return items;
}

function finish(display: Display, success?: boolean, endTime?: number) {
  display.task?.end(success, endTime);
  display.task = undefined;
  display.started = false;
}

/** Update stable output slots in place so the webview can keep their measured heights. */
const replaceOutputs = Effect.fnUntraced(function* (
  task: vscode.NotebookCellExecution,
  display: Display,
  next: readonly vscode.NotebookCellOutput[],
) {
  const current = task.cell.outputs;
  if (
    current.length !== display.outputs?.length ||
    next.length < current.length
  ) {
    yield* Effect.tryPromise(() => task.replaceOutput(next));
  } else {
    for (const [index, slot] of current.entries()) {
      if (display.outputs[index] !== next[index]) {
        yield* Effect.tryPromise(() =>
          task.replaceOutputItems(next[index].items, slot),
        );
      }
    }
    if (next.length > current.length)
      yield* Effect.tryPromise(() =>
        task.appendOutput(next.slice(current.length)),
      );
  }
  display.outputs = next;
});

const paint = Effect.fnUntraced(function* (
  code: VsCode.Interface,
  controller: Omit<vscode.NotebookController, "dispose">,
  cell: vscode.NotebookCell,
  display: Display,
  results: readonly Notebook.CellResult[],
  cache: WeakMap<object, vscode.NotebookCellOutput>,
) {
  let pending: Notebook.CellResult | undefined;
  let completed: Notebook.CellResult | undefined;
  for (const result of results) {
    if (result.controllerId !== controller.id) continue;
    const { state, created_at } = result.execution.value;
    if (state.status !== "completed") pending = result;
    else if (
      Notebook.isRetainedResult(result) &&
      (!completed ||
        (created_at ?? "") >= (completed.execution.value.created_at ?? ""))
    )
      completed = result;
  }
  const active = pending ?? completed;
  const switched = display.active !== active?.execution.value.id;
  if (switched) {
    finish(display);
    display.active = active?.execution.value.id;
  }
  if (!active) return;
  const state = active.execution.value.state;
  const visible = state.status === "queued" ? completed : active;
  const changed = visible && display.painted !== visible;
  if (!switched && !changed && !display.task && state.status === "completed")
    return;
  const task = (display.task ??= controller.createNotebookCellExecution(cell));
  if (state.status !== "queued" && !display.started) {
    task.start(state.started_at ? Date.parse(state.started_at) : undefined);
    display.started = true;
  }
  const update = Effect.gen(function* () {
    if (!changed) return;
    const next = outputs(code, visible, cache);
    // Keep the previous display until the rerun produces, clears, or finishes.
    if (
      next.length ||
      Option.exists(visible.output, ({ media }) => media === null) ||
      display.painted?.execution.value.id === visible.execution.value.id ||
      state.status === "completed"
    ) {
      yield* replaceOutputs(task, display, next);
      display.painted = visible;
    }
  });
  if (state.status !== "completed") {
    yield* update;
    return;
  }
  const success =
    state.outcome.kind === "succeeded"
      ? true
      : state.outcome.kind === "failed"
        ? false
        : undefined;
  yield* update.pipe(
    Effect.ensuring(
      Effect.sync(() =>
        finish(
          display,
          success,
          state.completed_at ? Date.parse(state.completed_at) : undefined,
        ),
      ),
    ),
  );
});

export const follow = Effect.fn("CellOutputs.follow")(function* (
  code: VsCode.Interface,
  controller: Omit<vscode.NotebookController, "dispose">,
  states: Stream.Stream<Notebook.Model>,
) {
  const displays = new Map<vscode.NotebookCell, Display>();
  const cache = new WeakMap<object, vscode.NotebookCellOutput>();
  let previous: Notebook.Model | undefined;
  yield* states.pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (state) {
        const { cells, results } = state;
        if (previous?.results === results && previous.cells === cells) return;
        previous = state;
        const visible = new Set<vscode.NotebookCell>();
        for (const { cell, id } of cells) {
          const result = HashMap.get(results, id);
          if (Option.isNone(result)) continue;
          visible.add(cell);
          const entries = result.value;
          let display = displays.get(cell);
          // An untouched cell keeps its entries, so a console append revisits its owner alone.
          if (display?.results === entries) continue;
          if (!display) displays.set(cell, (display = {}));
          display.results = entries;
          if (cell.index < 0 || cell.notebook.isClosed) continue;
          yield* paint(code, controller, cell, display, entries, cache).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not update notebook cell outputs").pipe(
                Effect.annotateLogs({ cause }),
              ),
            ),
          );
        }
        for (const [cell, display] of displays) {
          if (visible.has(cell)) continue;
          finish(display);
          displays.delete(cell);
        }
      }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        for (const display of displays.values()) finish(display);
      }),
    ),
  );
});
