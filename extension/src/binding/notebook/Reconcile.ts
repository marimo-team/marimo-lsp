/**
 * Reconciles an editor's draft with the latest notebook revision it has seen.
 * @module
 *
 * Each editor keeps its own base. It records the last value the editor
 * and host agreed on for each field and for the cell order.
 *
 * For example, another client might edit cell B while this editor submits
 * a change to cell A. Once the host accepts A, advance the base for A
 * alone. Keeping the old value of B lets `plan` detect the incoming edit.
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data, Equal, HashMap, Result, Struct } from "effect";

import {
  insertHostCells,
  planCellEdit,
} from "../../host/notebook/planCellEdit.ts";
import { readCell, type Revision } from "../../host/notebook/Revision.ts";

type CellId = typeof Schemas.CellId.Type;
type CellConfig = typeof Schemas.CellConfig.Type;
type Change = typeof Schemas.Change.Type;

/**
 * A cell with visible source and all configuration defaults filled in.
 *
 * Keep the ID when moving a cell. Give a pasted copy a new ID even when
 * its source matches the original.
 */
export interface Cell {
  readonly id: CellId;
  readonly code: string;
  readonly name: string;
  readonly config: CellConfig;
}

type Cells = readonly Cell[];
type CellsById = ReadonlyMap<CellId, Cell>;
type CellField = "code" | "name" | keyof CellConfig;

/** Describes the first change the planner could not merge safely. */
export type Conflict = Data.TaggedEnum<{
  /** The two orders cannot be combined or a snapshot contains duplicate IDs. */
  Order: {};

  /** A deletion overlaps an edit, or two different cells were created with the same ID. */
  Presence: { cellId: CellId };

  /** Both sides chose different values for the same field. */
  Field: { cellId: CellId; field: CellField };

  /** The host did not supply the source needed to compare this cell. */
  SourceUnavailable: { cellId: CellId };
}>;

/** Use `Conflict.$match` to explain why reconciliation stopped. */
export const Conflict = Data.taggedEnum<Conflict>();

/**
 * The next action for the editor to take.
 *
 * Use `baseOnSuccess` only after the requested edit succeeds. If either
 * side rejects the edit, keep the previous base. In both cases, read the
 * draft and host revision again before calling `plan`.
 */
export type Decision = Data.TaggedEnum<{
  /** Both sides agree. Keep `base` for the next edit. */
  Ready: { base: Cells };

  /**
   * Apply the merged cells to the draft if it is still current.
   * The next base contains the host values so local edits remain pending.
   */
  ApplyToEditor: { cells: Cells; baseOnSuccess: Cells };

  /**
   * Submit all changes in one `Edit` request. After acceptance, wait until
   * the host stream reaches at least the version in the reply.
   */
  SubmitToHost: { changes: readonly Change[]; baseOnSuccess: Cells };

  /** Leave both sides and the base unchanged until the conflict is resolved. */
  Conflict: { reason: Conflict };
}>;

/** Use `Decision.$match` to handle every outcome of `plan`. */
export const Decision = Data.taggedEnum<Decision>();

function indexCells(cells: Cells): CellsById | undefined {
  const byId = new Map<CellId, Cell>();

  for (const { id, code, name, config } of cells) {
    if (byId.has(id)) return undefined;

    // Compare only editable content. Host etags and editor handles can differ.
    byId.set(id, { id, code: code.replace(/\r\n?/g, "\n"), name, config });
  }

  return byId;
}

// Source is one field. Each configuration setting can change independently.
function cellFields({ code, name, config }: Cell) {
  return { code, name, ...config };
}

function mergeFields<A extends object>(base: A, editor: A, host: A) {
  const merged = { ...host };

  for (const key of Struct.keys(base)) {
    if (editor[key] === base[key]) continue;

    if (host[key] !== base[key] && host[key] !== editor[key]) {
      return Result.fail(key);
    }

    merged[key] = editor[key];
  }

  return Result.succeed(merged);
}

function mergeCell(
  cellId: CellId,
  base: Cell | undefined,
  editor: Cell | undefined,
  host: Cell | undefined,
): Result.Result<Cell | undefined, Conflict> {
  if (Equal.equals(editor, host) || Equal.equals(host, base)) {
    return Result.succeed(editor);
  }

  if (Equal.equals(editor, base)) return Result.succeed(host);

  if (!base || !editor || !host) {
    return Result.fail(Conflict.Presence({ cellId }));
  }

  const result = mergeFields(
    cellFields(base),
    cellFields(editor),
    cellFields(host),
  );

  if (Result.isFailure(result)) {
    return Result.fail(Conflict.Field({ cellId, field: result.failure }));
  }

  const { code, name, ...config } = result.success;
  return Result.succeed({ id: cellId, code, name, config });
}

function mergeOrder(
  base: readonly CellId[],
  editor: readonly CellId[],
  host: readonly CellId[],
) {
  if (Equal.equals(editor, host) || Equal.equals(host, base)) return editor;
  if (Equal.equals(editor, base)) return host;

  // We can preserve editor moves and deletions if the host only inserted cells.
  const baseIds = new Set(base);
  const existingOrder = host.filter((id) => baseIds.has(id));
  if (!Equal.equals(existingOrder, base)) return undefined;

  // If both sides inserted the same ID, they may disagree on its position.
  const editorIds = new Set(editor);
  if (host.some((id) => !baseIds.has(id) && editorIds.has(id))) {
    return undefined;
  }

  const remaining = host.filter((id) => !baseIds.has(id) || editorIds.has(id));
  return insertHostCells(editor, remaining);
}

function mergeCells(
  base: CellsById,
  editor: CellsById,
  host: Revision,
): Result.Result<{ cells: Cells; hostCells: Cells }, Conflict> {
  const baseOrder = [...base.keys()];
  const editorOrder = [...editor.keys()];
  const hostOrder = host.document.order;
  const hostIds = new Set(hostOrder);

  if (
    hostIds.size !== hostOrder.length ||
    hostIds.size !== HashMap.size(host.cells)
  ) {
    return Result.fail(Conflict.Order());
  }

  // Visit host cells in display order so the next base preserves that order.
  // Include deleted cells to catch edits that overlap a deletion.
  const ids = new Set([...hostOrder, ...baseOrder, ...editorOrder]);
  const hostCells: Cell[] = [];
  const merged = new Map<CellId, Cell>();

  for (const id of ids) {
    const current = readCell(host, id);
    if (!current && hostIds.has(id)) {
      return Result.fail(Conflict.SourceUnavailable({ cellId: id }));
    }
    if (current) hostCells.push(current);

    const result = mergeCell(id, base.get(id), editor.get(id), current);
    if (Result.isFailure(result)) return Result.fail(result.failure);

    if (result.success) merged.set(id, result.success);
  }

  const order = mergeOrder(baseOrder, editorOrder, hostOrder);
  if (!order) return Result.fail(Conflict.Order());

  const cells: Cell[] = [];

  for (const id of order) {
    const cell = merged.get(id);
    if (!cell) return Result.fail(Conflict.Presence({ cellId: id }));

    cells.push(cell);
  }

  return Result.succeed({ cells, hostCells });
}

/**
 * Plans one step by comparing the draft and host revision with their common base.
 *
 * Apply incoming changes first so a later cell replacement includes
 * fields edited by other clients. A conflict stops the entire edit.
 *
 * @param base The last agreed cells in display order.
 * @param editor The current draft in display order, including unsaved edits.
 * @param host The latest complete revision observed by this editor.
 */
export function plan(base: Cells, editor: Cells, host: Revision): Decision {
  const baseById = indexCells(base);
  const editorById = indexCells(editor);

  if (!baseById || !editorById) {
    return Decision.Conflict({ reason: Conflict.Order() });
  }

  const result = mergeCells(baseById, editorById, host);
  if (Result.isFailure(result)) {
    return Decision.Conflict({ reason: result.failure });
  }

  const { cells, hostCells } = result.success;
  if (!Equal.equals(cells, [...editorById.values()])) {
    return Decision.ApplyToEditor({
      cells,
      baseOnSuccess: hostCells,
    });
  }

  // We considered every host cell above, so any omission is a deletion.
  const changes = planCellEdit(host, cells, new Set(host.document.order));

  if (changes.length === 0) return Decision.Ready({ base: cells });

  return Decision.SubmitToHost({ changes, baseOnSuccess: cells });
}
