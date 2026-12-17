/**
 * Tracks cell identity and source versions for one VS Code notebook.
 * @module
 *
 * Live cell objects follow editor moves. A file reload replaces the objects,
 * so only cells from that load participate in source matching.
 */
import * as S from "@marimo-team/host-protocol/Schemas";
import { Effect, Equal } from "effect";
import { SecureRandom } from "effect/crypto";
import type * as vscode from "vscode";

import { LanguageId } from "../constants.ts";
import type * as Kernel from "../host/notebook/Kernel.ts";
import * as VsCode from "../platform/VsCode.ts";
import type * as Workspace from "../platform/Workspace.ts";
import { matchCells } from "./matchCells.ts";

/** Identifies a cell across edits and moves. */
type CellId = typeof S.CellId.Type;

/** Keeps the source stable for analysis even as the live VS Code cell changes. */
export interface Cell {
  readonly id: CellId;
  readonly cell: vscode.NotebookCell;
  readonly code: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  /** The text document version when the source was read. */
  readonly version: number;
}

/** Cells in editor order at the time of a buffer read. */
export type Cells = readonly Cell[];

/** Reads the cells in editor order and reuses each unchanged cell's snapshot. */
function readCells(
  document: vscode.NotebookDocument,
  pendingCellIds: Set<CellId>,
  previous: Cells = [],
  reload?: number,
) {
  const sources = new Map(previous.map((source) => [source.cell, source]));
  const cells = document.getCells();
  const setup = cells.find((cell) => cell.metadata.isSetup);
  const reloaded = new Map<vscode.NotebookCell, CellId>();
  if (reload !== undefined) {
    // A file reload replaces editor cells. Match their source before assigning IDs.
    const handles = new Set(cells);
    const before = previous.filter(
      ({ cell, id }) => !handles.has(cell) && id !== "setup",
    );
    const after = cells.filter(
      (cell) =>
        cell !== setup &&
        !sources.has(cell) &&
        cell.metadata.marimoLoadId === reload,
    );
    const matches = matchCells(
      before.map(({ code }) => code),
      after.map((cell) => cell.document.getText()),
    );
    matches.forEach((old, i) => {
      if (old !== undefined) reloaded.set(after[i], before[old].id);
    });
  }

  return cells.map((cell) => {
    let source = sources.get(cell);
    // Pasting a setup block can change which cell owns the reserved ID.
    if (source && (source.id === "setup") !== (cell === setup)) {
      source = undefined;
    }
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    ) {
      return source;
    }

    // A pasted cell can carry another cell's metadata. Only accept IDs
    // supplied by the kernel while inserting its new cells.
    let id = source?.id ?? reloaded.get(cell);
    if (id === undefined) {
      if (cell === setup) id = S.CellId.make("setup");
      else if (pendingCellIds.delete(cell.metadata.id))
        id = S.CellId.make(cell.metadata.id);
      else id = S.CellId.make(SecureRandom.uuidV4Unsafe());
    }
    return {
      id,
      cell: Equal.byReferenceUnsafe(cell),
      code: cell.document.getText(),
      metadata: cell.metadata,
      version: cell.document.version,
    };
  });
}

/** Reads the current editor even when a workspace notification is still queued. */
export const make = Effect.fnUntraced(function* (doc: vscode.NotebookDocument) {
  const { workspace } = yield* VsCode.Service;
  const pendingCellIds = new Set<CellId>();
  let cells: Cells = readCells(doc, pendingCellIds);
  let editorVersion = doc.version;
  let loadId: unknown = doc.metadata.marimoLoadId;
  function read() {
    const nextLoad: unknown = doc.metadata.marimoLoadId;
    const reload =
      typeof nextLoad === "number" && nextLoad !== loadId
        ? nextLoad
        : undefined;
    if (doc.version === editorVersion && reload === undefined) {
      return cells;
    }

    editorVersion = doc.version;
    loadId = nextLoad;
    cells = readCells(doc, pendingCellIds, cells, reload);
    return cells;
  }

  const insertKernelCells = Effect.fnUntraced(
    function* ({ order, created }: Kernel.CodeModeChange) {
      const existing = read();
      const positions = new Map(existing.map((source, i) => [source.id, i]));
      // Walk backward so each new cell is inserted before the next cell still in the editor.
      let index = existing.length;
      const groups = new Map<number, Workspace.CodeCell[]>();
      for (const id of order.toReversed()) {
        const cell = created.get(id);
        if (!cell || positions.has(id)) {
          index = positions.get(id) ?? index;
          continue;
        }
        const group = groups.get(index) ?? [];
        group.push({
          value: cell.code,
          languageId: LanguageId.Python,
          metadata: {
            id,
            isSetup: id === "setup",
            name: cell.name,
            config: cell.config,
          },
        });
        groups.set(index, group);
        // VS Code can report the insertion before the edit promise resolves.
        pendingCellIds.add(id);
      }
      if (!groups.size) {
        return;
      }

      const insertions = Array.from(groups, ([index, cells]) => ({
        index,
        cells: cells.reverse(),
      }));

      if (yield* workspace.insertNotebookCells(doc, insertions)) {
        read();
      } else {
        yield* Effect.logWarning(
          "VS Code could not insert the cells created by marimo.",
        );
      }
    },
    // The notebook lock allows only one insertion at a time.
    Effect.ensuring(Effect.sync(() => pendingCellIds.clear())),
    Effect.catch((error) =>
      Effect.logWarning("Could not apply a host notebook edit", error.message),
    ),
  );

  return { read, insertKernelCells };
});
