/**
 * Reconciles an editor's draft with the latest revision it has seen.
 * @module
 *
 * The base tracks the last agreed value of each field and the cell order.
 * If another client edits B while the host accepts our edit to A, advance
 * the base for A alone. The next pass can then pick up the change to B.
 */
import type { Document } from "@marimo-team/host";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data, Equal, HashMap, Option, Result, Struct } from "effect";

import {
  insertHostCells,
  planCellEdit,
} from "../../host/notebook/planCellEdit.ts";

type CellId = typeof Schemas.CellId.Type;
type CellConfig = typeof Schemas.CellConfig.Type;
type Change = typeof Schemas.Change.Type;

/** Keep the ID across moves and assign a new one to pasted copies. */
export interface Cell {
  readonly id: CellId;
  readonly code: string;
  readonly name: string;
  readonly config: CellConfig;
}

type Cells = readonly Cell[];
type CellsById = ReadonlyMap<CellId, Cell>;
type CellField = "code" | "name" | keyof CellConfig;

/** The first change the planner could not merge safely. */
export type Conflict = Data.TaggedEnum<{
  /** Incompatible moves, duplicate IDs or an incomplete host revision. */
  Order: {};
  /** A deletion overlaps an edit, or two different cells share a new ID. */
  Presence: { cellId: CellId };
  /** Both sides changed the same field to different values. */
  Field: { cellId: CellId; field: CellField };
  /** The host withheld the source of an existing cell. */
  SourceUnavailable: { cellId: CellId };
}>;

export const Conflict = Data.taggedEnum<Conflict>();

/**
 * The next action for the editor.
 *
 * Advance to `baseOnSuccess` only if the edit succeeds. On rejection, keep
 * the previous base. Read both sides again before calling `plan`.
 */
export type Decision = Data.TaggedEnum<{
  /** Both sides agree. Keep `base` for the next edit. */
  Ready: { base: Cells };
  /** Apply the merged cells only if the draft is still current. */
  ApplyToEditor: { cells: Cells; baseOnSuccess: Cells };
  /** Submit one edit, then wait for the stream to reach the version in the reply. */
  SubmitToHost: { changes: readonly Change[]; baseOnSuccess: Cells };
  /** Leave both sides unchanged. */
  Conflict: { reason: Conflict };
}>;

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
  base: CellsById,
  editor: CellsById,
  host: readonly CellId[],
) {
  const original = [...base.keys()];
  const draft = [...editor.keys()];

  if (Equal.equals(draft, host) || Equal.equals(host, original)) return draft;
  if (Equal.equals(draft, original)) return host;

  // Combine editor moves with host insertions only if the host left the
  // original cells in place and the new IDs are unique to the host.
  const existing = host.filter((id) => base.has(id));
  if (!Equal.equals(existing, original)) return undefined;
  if (host.some((id) => !base.has(id) && editor.has(id))) return undefined;

  const remaining = host.filter((id) => !base.has(id) || editor.has(id));
  return insertHostCells(draft, remaining);
}

function mergeCells(
  base: CellsById,
  editor: CellsById,
  host: Document.Document,
): Result.Result<{ cells: Cells; hostCells: Cells }, Conflict> {
  const hostIds = new Set(host.record.order);
  if (
    hostIds.size !== host.record.order.length ||
    hostIds.size !== HashMap.size(host.cells)
  ) {
    return Result.fail(Conflict.Order());
  }

  // Visit host cells in display order, then check deletions against local edits.
  const ids = new Set([...hostIds, ...base.keys(), ...editor.keys()]);
  const hostCells: Cell[] = [];
  const merged = new Map<CellId, Cell>();

  for (const id of ids) {
    const record = Option.getOrUndefined(HashMap.get(host.cells, id));
    if (hostIds.has(id) && record?.id !== id) {
      return Result.fail(Conflict.Order());
    }
    if (record?.code === null) {
      return Result.fail(Conflict.SourceUnavailable({ cellId: id }));
    }

    const current = record && {
      id,
      code: record.code,
      name: record.name,
      config: record.config,
    };
    if (current) hostCells.push(current);

    const result = mergeCell(id, base.get(id), editor.get(id), current);
    if (Result.isFailure(result)) return Result.fail(result.failure);
    if (result.success) merged.set(id, result.success);
  }

  const order = mergeOrder(base, editor, host.record.order);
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
 * Plans one step from the last agreed cells, the current draft and a complete host revision.
 *
 * Apply incoming changes first so a later cell replacement preserves the
 * fields edited by another client. A conflict stops the entire edit.
 */
export function plan(
  base: Cells,
  editor: Cells,
  host: Document.Document,
): Decision {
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
    // Keep local edits pending by advancing the base only to what the host has seen.
    return Decision.ApplyToEditor({ cells, baseOnSuccess: hostCells });
  }

  // We considered every host cell above, so any omission is a deletion.
  const changes = planCellEdit(host, cells, new Set(host.record.order));

  if (changes.length === 0) return Decision.Ready({ base: cells });

  return Decision.SubmitToHost({ changes, baseOnSuccess: cells });
}
