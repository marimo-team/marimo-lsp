/**
 * Displays each cell's execution results in VS Code.
 *
 * @module
 *
 * Each controller displays its own executions. A rerun keeps the previous
 * output visible until it produces output, clears it, or finishes. Cells
 * without executions keep their existing previews.
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, HashMap, Option, Stream } from "effect";
import type * as vscode from "vscode";

import type * as Notebooks from "../../platform/Notebooks.ts";
import type * as VsCode from "../../platform/VsCode.ts";
import * as RendererProtocol from "../../renderer/Protocol.ts";
import * as Notebook from "./Notebook.ts";

type Media = typeof Schemas.Media.Type;
type CellId = typeof Schemas.CellId.Type;
const tracebackMime = "application/vnd.marimo+traceback";

// VS Code serializes the item. The renderer validates it before mounting the output.
function rendererItem(
  code: VsCode.Interface,
  item: typeof RendererProtocol.OutputItem.Encoded,
) {
  return code.NotebookCellOutputItem.json(item, RendererProtocol.mimeType);
}

interface CellDisplay {
  lastResults?: readonly Notebook.CellResult[];
  executionId?: string;
  displayedResult?: Notebook.CellResult;
  task?: vscode.NotebookCellExecution;
  started?: boolean;
  renderedOutputs?: readonly vscode.NotebookCellOutput[];
}

function mediaItem(
  code: VsCode.Interface,
  media: Media,
  cellId?: CellId | null,
) {
  const { mimetype, data } = media;

  // Only marimo custom elements need a widget connection. VS Code can render
  // ordinary HTML and the other media types directly.
  if (cellId && mimetype === "text/html" && data.includes("<marimo-")) {
    return rendererItem(code, { cell_id: cellId, media });
  }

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

/** Orders console entries, the result, diagnostics, and links to related cells for display. */
function renderOutputs(
  code: VsCode.Interface,
  result: Notebook.CellResult,
  cache: WeakMap<object, vscode.NotebookCellOutput>,
) {
  // Keep output objects for unchanged records so updateOutputs can skip their slots.
  function render(record: object, item: () => vscode.NotebookCellOutputItem) {
    const previous = cache.get(record);
    if (previous) {
      return previous;
    }

    const output = new code.NotebookCellOutput([item()]);
    cache.set(record, output);
    return output;
  }

  const cellId = result.execution.value.cell_id;
  const entries = Array.from(HashMap.values(result.consoles)).sort(
    (a, b) => a.seq - b.seq,
  );
  const outputs = entries.map((entry) =>
    render(entry, () => {
      const { content } = entry;
      return content.kind === "media"
        ? mediaItem(code, content.media, cellId)
        : code.NotebookCellOutputItem[content.stream](content.text);
    }),
  );

  const media = Option.flatMapNullishOr(result.output, ({ media }) => media);
  if (Option.isSome(media)) {
    outputs.push(
      render(media.value, () => mediaItem(code, media.value, cellId)),
    );
  }

  const state = result.execution.value.state;
  if (state.status !== "completed") {
    return outputs;
  }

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
    ) {
      return outputs;
    }

    const { name, message, traceback } = outcome.error;
    const error = new Error(message);
    error.name = name ?? "Error";
    error.stack = traceback?.mimetype === "text/plain" ? traceback.data : "";
    outputs.push(
      new code.NotebookCellOutput([
        traceback && traceback.mimetype !== "text/plain"
          ? mediaItem(code, traceback)
          : code.NotebookCellOutputItem.error(error),
      ]),
    );
  } else if (outcome.kind === "skipped") {
    outputs.push(
      new code.NotebookCellOutput([
        code.NotebookCellOutputItem.text(outcome.message),
      ]),
    );
  }

  if (cellId && (outcome.kind === "failed" || outcome.kind === "skipped")) {
    // The host includes the current cell in cross-cell diagnostics.
    const diagnostic = outcome.kind === "failed" ? outcome.error : outcome;
    const related = diagnostic.related.filter(
      (entry) => entry.cell_id !== cellId,
    );
    if (related.length) {
      outputs.push(
        new code.NotebookCellOutput([rendererItem(code, { related })]),
      );
    }
  }

  return outputs;
}

// VS Code uses undefined when an execution has no success or failure status.
const successByOutcome = {
  succeeded: true,
  failed: false,
  skipped: undefined,
  cancelled: undefined,
};

function endExecution(
  display: CellDisplay,
  success?: boolean,
  endTime?: number,
) {
  display.task?.end(success, endTime);
  display.task = undefined;
  display.started = false;
}

/** Updates existing output slots in place so the webview can preserve their heights. */
const updateOutputs = Effect.fnUntraced(function* (
  task: vscode.NotebookCellExecution,
  display: CellDisplay,
  next: readonly vscode.NotebookCellOutput[],
) {
  const current = task.cell.outputs;
  if (
    current.length !== display.renderedOutputs?.length ||
    next.length < current.length
  ) {
    yield* Effect.tryPromise(() => task.replaceOutput(next));
  } else {
    for (const [index, slot] of current.entries()) {
      if (display.renderedOutputs[index] !== next[index]) {
        yield* Effect.tryPromise(() =>
          task.replaceOutputItems(next[index].items, slot),
        );
      }
    }

    if (next.length > current.length) {
      yield* Effect.tryPromise(() =>
        task.appendOutput(next.slice(current.length)),
      );
    }
  }
  display.renderedOutputs = next;
});

const updateCell = Effect.fnUntraced(function* (
  code: VsCode.Interface,
  controller: Notebooks.Controller,
  cell: vscode.NotebookCell,
  display: CellDisplay,
  results: readonly Notebook.CellResult[],
  cache: WeakMap<object, vscode.NotebookCellOutput>,
) {
  let pending: Notebook.CellResult | undefined;
  let completed: Notebook.CellResult | undefined;
  for (const result of results) {
    if (result.controllerId !== controller.id) {
      continue;
    }

    const { state, created_at } = result.execution.value;
    if (state.status !== "completed") {
      pending = result;
    } else if (
      Notebook.canRetainResult(result) &&
      (!completed ||
        (created_at ?? "") >= (completed.execution.value.created_at ?? ""))
    ) {
      completed = result;
    }
  }

  const active = pending ?? completed;
  const executionChanged = display.executionId !== active?.execution.value.id;
  if (executionChanged) {
    endExecution(display);
    display.executionId = active?.execution.value.id;
  }
  if (!active) {
    return;
  }

  const state = active.execution.value.state;
  const visible = state.status === "queued" ? completed : active;
  const resultChanged = visible && display.displayedResult !== visible;
  if (
    !executionChanged &&
    !resultChanged &&
    !display.task &&
    state.status === "completed"
  ) {
    return;
  }

  const task = (display.task ??= controller.createNotebookCellExecution(cell));
  if (state.status !== "queued" && !display.started) {
    task.start(state.started_at ? Date.parse(state.started_at) : undefined);
    display.started = true;
  }

  const updateDisplay = Effect.gen(function* () {
    if (!resultChanged) {
      return;
    }

    const next = renderOutputs(code, visible, cache);
    if (
      next.length ||
      Option.exists(visible.output, ({ media }) => media === null) ||
      display.displayedResult?.execution.value.id ===
        visible.execution.value.id ||
      state.status === "completed"
    ) {
      yield* updateOutputs(task, display, next);
      display.displayedResult = visible;
    }
  });

  if (state.status !== "completed") {
    yield* updateDisplay;
    return;
  }

  yield* updateDisplay.pipe(
    Effect.ensuring(
      Effect.sync(() =>
        endExecution(
          display,
          successByOutcome[state.outcome.kind],
          state.completed_at ? Date.parse(state.completed_at) : undefined,
        ),
      ),
    ),
  );
});

/**
 * Displays live cell outputs and execution status for one notebook controller.
 *
 * Pass the selected document's model stream from the open notebooks service.
 * A dependent cell can receive output even when the user ran only its upstream
 * cell. Ending or interrupting the stream ends any open VS Code cell executions.
 */
export const renderChanges = Effect.fn("CellOutputs.renderChanges")(function* (
  code: VsCode.Interface,
  controller: Notebooks.Controller,
  models: Stream.Stream<Notebook.Model>,
) {
  const displays = new Map<vscode.NotebookCell, CellDisplay>();
  const cache = new WeakMap<object, vscode.NotebookCellOutput>();
  let previous: Notebook.Model | undefined;

  yield* models.pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (model) {
        const { cells, results } = model;
        if (previous?.results === results && previous.cells === cells) {
          return;
        }
        previous = model;

        const cellsWithResults = new Set<vscode.NotebookCell>();
        for (const { cell, id } of cells) {
          const result = HashMap.get(results, id);
          if (Option.isNone(result)) {
            continue;
          }
          cellsWithResults.add(cell);

          const entries = result.value;
          let display = displays.get(cell);
          // A change to another cell preserves this result array.
          if (display?.lastResults === entries) {
            continue;
          }
          if (!display) {
            displays.set(cell, (display = {}));
          }
          display.lastResults = entries;
          if (cell.index < 0 || cell.notebook.isClosed) {
            continue;
          }

          yield* updateCell(
            code,
            controller,
            cell,
            display,
            entries,
            cache,
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not update notebook cell outputs").pipe(
                Effect.annotateLogs({ cause }),
              ),
            ),
          );
        }

        for (const [cell, display] of displays) {
          if (cellsWithResults.has(cell)) {
            continue;
          }
          endExecution(display);
          displays.delete(cell);
        }
      }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        for (const display of displays.values()) {
          endExecution(display);
        }
      }),
    ),
  );
});
