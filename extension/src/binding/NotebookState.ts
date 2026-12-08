/** The editor owns the document. Runtime records and cell results come from its
 * Python child. Observers share this state for the lifetime of the open notebook.
 */
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Equal, HashMap } from "effect";
import type * as vscode from "vscode";

import type { Frame } from "../host/HostNotebook.ts";
import * as NotebookModel from "../host/NotebookModel.ts";

interface Source {
  readonly cell: vscode.NotebookCell;
  readonly code: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly version: number;
}

export interface State {
  readonly id: typeof S.NotebookId.Type;
  readonly cells: readonly Source[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly runtime: NotebookModel.Model["runtime"];
  readonly runs: NotebookModel.Model["runs"];
  readonly results: HashMap.HashMap<
    vscode.NotebookCell,
    readonly NotebookModel.ExecutionResult[]
  >;
}

export interface Observation {
  readonly state: State;
  readonly snapshot: boolean;
  readonly cell?: vscode.NotebookCell;
  readonly removed?: readonly vscode.NotebookCell[];
}

/** Reuse the source text of unchanged cells on an edit or reorder. */
export function readCells(
  document: vscode.NotebookDocument,
  previous: readonly Source[],
) {
  const sources = new Map(previous.map((source) => [source.cell, source]));
  return document.getCells().map((cell) => {
    const source = sources.get(cell);
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    )
      return source;
    return {
      cell: Equal.byReferenceUnsafe(cell),
      code: cell.document.getText(),
      metadata: cell.metadata,
      version: cell.document.version,
    };
  });
}

function isCompleted({ execution: { state } }: NotebookModel.ExecutionResult) {
  return (
    state.status === "completed" &&
    !(state.outcome.kind === "skipped" && state.outcome.reason === "superseded")
  );
}

/** Only completed results can outlive their Python environment. */
export function retained(results: State["results"]) {
  let kept: State["results"] = HashMap.empty();
  for (const [cell, entries] of results) {
    const completed = entries.filter(isCompleted);
    if (completed.length) kept = HashMap.set(kept, cell, completed);
  }
  return kept;
}

export function applyFrame(
  previous: State,
  frame: Frame,
  cells: ReadonlyMap<NotebookModel.CellId, vscode.NotebookCell>,
  retained: Map<vscode.NotebookCell, readonly NotebookModel.ExecutionResult[]>,
): Observation {
  const { model, snapshot } = frame;
  let cell: vscode.NotebookCell | undefined;
  let results = snapshot ? HashMap.fromIterable(retained) : previous.results;
  const ids = snapshot
    ? HashMap.keys(model.executionsByCell)
    : frame.cell
      ? [frame.cell]
      : [];
  for (const id of ids) {
    const editorCell = cells.get(id);
    if (
      !editorCell ||
      editorCell.index < 0 ||
      editorCell.index >= editorCell.notebook.cellCount ||
      editorCell.notebook.cellAt(editorCell.index) !== editorCell
    )
      continue;
    if (!snapshot) cell = editorCell;
    const records = NotebookModel.resultsFor(model, id);
    const saved = retained.get(editorCell);
    // The replacement child may replay an older session from disk.
    const active = saved
      ? records.filter((r) => r.execution.runtime_id !== null)
      : records;
    const completed = active.some(isCompleted);
    if (completed) retained.delete(editorCell);
    // A queued execution can keep showing the previous environment's output.
    const entries = saved && !completed ? [...saved, ...active] : active;
    results = entries.length
      ? HashMap.set(results, editorCell, entries)
      : HashMap.remove(results, editorCell);
  }
  return {
    state: { ...previous, runtime: model.runtime, runs: model.runs, results },
    snapshot,
    cell,
  };
}
