/**
 * Project retained executions into VS Code. A queued rerun can coexist with
 * the previous result. Its items take over when it starts. Snapshot cells
 * without executions keep whatever preview VS Code already displays.
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Stream } from "effect";
import type * as vscode from "vscode";

import type { CellEvent, Update } from "../host/HostNotebook.ts";
import type * as VsCode from "../platform/VsCode.ts";

type Execution = typeof Schemas.Execution.Type;
type Media = typeof Schemas.Media.Type;
const tracebackMime = "application/vnd.marimo+traceback";

interface Result {
  execution: Execution;
  readonly console: Map<
    string,
    { seq: number; traceback: boolean; output: vscode.NotebookCellOutput }
  >;
  output?: vscode.NotebookCellOutput | null;
  dirty: boolean;
}

interface Display {
  readonly results: Map<string, Result>;
  active?: Result;
  painted?: Result;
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

function apply(
  code: VsCode.Interface,
  display: Display,
  event: CellEvent["event"],
) {
  switch (event.event) {
    case "execution": {
      const execution = event.data.execution;
      const result = display.results.get(execution.id);
      if (result) {
        result.dirty ||=
          result.execution.state.status !== execution.state.status;
        result.execution = execution;
      } else {
        display.results.set(execution.id, {
          execution,
          console: new Map(),
          dirty: true,
        });
      }
      break;
    }
    case "execution.removed":
      display.results.delete(event.data.id);
      break;
    case "output": {
      const { execution_id, media } = event.data.output;
      const result = display.results.get(execution_id);
      if (result) {
        result.output = media
          ? new code.NotebookCellOutput([mediaItem(code, media)])
          : null;
        result.dirty = true;
      }
      break;
    }
    case "console": {
      const { execution_id, id, seq, content } = event.data.console;
      const result = display.results.get(execution_id);
      if (result) {
        const item =
          content.kind === "media"
            ? mediaItem(code, content.media)
            : code.NotebookCellOutputItem[content.stream](content.text);
        result.console.set(id, {
          seq,
          traceback:
            content.kind === "media" &&
            content.media.mimetype === tracebackMime,
          output: new code.NotebookCellOutput([item]),
        });
        result.dirty = true;
      }
      break;
    }
    case "console.removed":
      for (const result of display.results.values()) {
        if (result.console.delete(event.data.id)) result.dirty = true;
      }
      break;
  }
}

function outputs(code: VsCode.Interface, result: Result) {
  const entries = Array.from(result.console.values()).sort(
    (a, b) => a.seq - b.seq,
  );
  const items = entries.map((entry) => entry.output);
  if (result.output) items.push(result.output);
  const state = result.execution.state;
  if (state.status !== "completed") return items;
  const { outcome } = state;
  if (outcome.kind === "failed") {
    // marimo reports the cell's own exception both in the console and in its outcome.
    if (
      outcome.error.kind === "exception" &&
      outcome.error.related.length === 0 &&
      entries.some((entry) => entry.traceback)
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
) {
  let pending: Result | undefined;
  let completed: Result | undefined;
  for (const result of display.results.values()) {
    const { state, created_at } = result.execution;
    if (state.status !== "completed") pending = result;
    else if (
      !(
        state.outcome.kind === "skipped" &&
        state.outcome.reason === "superseded"
      ) &&
      (!completed ||
        (created_at ?? "") >= (completed.execution.created_at ?? ""))
    )
      completed = result;
  }
  const active = pending ?? completed;
  const switched = display.active !== active;
  if (switched) {
    finish(display);
    display.active = active;
  }
  if (!active) return;
  const state = active.execution.state;
  const visible = state.status === "queued" ? completed : active;
  const changed = visible && (visible.dirty || display.painted !== visible);
  if (!switched && !changed && !display.task && state.status === "completed")
    return;
  const task = (display.task ??= controller.createNotebookCellExecution(cell));
  if (state.status !== "queued" && !display.started) {
    task.start(state.started_at ? Date.parse(state.started_at) : undefined);
    display.started = true;
  }
  const update = Effect.gen(function* () {
    if (!visible || !changed) return;
    const next = outputs(code, visible);
    // Keep the previous display until the rerun produces, clears, or finishes.
    if (
      next.length ||
      visible.output === null ||
      display.painted === visible ||
      state.status === "completed"
    ) {
      yield* replaceOutputs(task, display, next);
      visible.dirty = false;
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

export const follow = Effect.fn("CellResults.follow")(function* (
  code: VsCode.Interface,
  controller: Omit<vscode.NotebookController, "dispose">,
  stream: Stream.Stream<Update>,
) {
  const displays = new Map<vscode.NotebookCell, Display>();
  function reset() {
    for (const display of displays.values()) finish(display);
    displays.clear();
  }
  yield* stream.pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (update) {
        if (update.snapshot) reset();
        const changed = new Set<vscode.NotebookCell>();
        for (const { cell, event } of update.events) {
          if (cell.index < 0 || cell.notebook.isClosed) continue;
          const display = displays.get(cell) ?? {
            results: new Map<string, Result>(),
          };
          displays.set(cell, display);
          apply(code, display, event);
          changed.add(cell);
        }
        for (const cell of changed) {
          const display = displays.get(cell);
          if (display)
            yield* paint(code, controller, cell, display).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "Could not update notebook cell outputs",
                ).pipe(Effect.annotateLogs({ cause })),
              ),
            );
        }
      }),
    ),
    Effect.ensuring(Effect.sync(reset)),
  );
});
