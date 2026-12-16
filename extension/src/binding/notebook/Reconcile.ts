/**
 * Reconciles an editor's cells with a complete host revision.
 * @module
 *
 * The base records the last agreed value of each field and the cell order.
 * It can differ from every revision the host has stored. If we submit A
 * while another client edits B, the base advances for A alone. The editor
 * still needs to receive B.
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data, Equal, Result, Struct } from "effect";

import {
  insertHostCells,
  planCellEdit,
} from "../../host/notebook/planCellEdit.ts";

type CellId = typeof Schemas.CellId.Type;
type CellConfig = typeof Schemas.CellConfig.Type;
type Etag = typeof Schemas.Etag.Type;

/** The editable fields of a cell with a known identity and visible source. */
export interface Cell {
  readonly id: CellId;
  readonly code: string;
  readonly name: string;
  readonly config: CellConfig;
}

interface HostCell extends Cell {
  readonly etag: Etag;
}

/** Cells in display order and the etags needed to edit that same revision. */
export interface HostRevision {
  readonly document: { readonly order_etag: Etag };
  readonly cells: readonly HostCell[];
}

type Cells = readonly Cell[];
type CellField = "code" | "name" | keyof CellConfig;

/** Identifies what the editor and host could not merge. */
export type Conflict = Data.TaggedEnum<{
  /** The cell order is ambiguous or a snapshot contains duplicate IDs. */
  Order: {};
  /** One side deleted a cell the other edited, or both created different cells with the same ID. */
  Presence: { cellId: CellId };
  /** Both sides changed the same field to different values. */
  Field: { cellId: CellId; field: CellField };
}>;

export const Conflict = Data.taggedEnum<Conflict>();

/**
 * Describes one step toward agreement.
 *
 * On success, use `baseOnSuccess` for the next pass. On rejection, keep
 * the previous base. Always read both sides again, since the user can
 * keep typing and other clients can edit while a request is in flight.
 */
export type Decision = Data.TaggedEnum<{
  /** Both sides already agree. */
  Ready: { base: Cells };
  /** Apply the differences to the observed editor, then verify the result. */
  ApplyToEditor: { cells: Cells; baseOnSuccess: Cells };
  /** Submit one edit. Wait for its reply and a host revision at least that recent. */
  SubmitToHost: {
    changes: readonly (typeof Schemas.Change.Type)[];
    baseOnSuccess: Cells;
  };
  /** Preserve both sides until the conflict is resolved. */
  Conflict: { reason: Conflict };
}>;

export const Decision = Data.taggedEnum<Decision>();

// Host versions, etags and editor handles have no bearing on content equality.
function editable({ id, code, name, config }: Cell): Cell {
  return { id, code: code.replace(/\r\n?/g, "\n"), name, config };
}

function fields({ code, name, config }: Cell) {
  return { code, name, ...config };
}

// Each field is a scalar. Treat the entire source as one field.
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

  const result = mergeFields(fields(base), fields(editor), fields(host));
  if (Result.isFailure(result)) {
    return Result.fail(Conflict.Field({ cellId, field: result.failure }));
  }
  const { code, name, ...config } = result.success;
  return Result.succeed({ id: cellId, code, name, config });
}

function mergeOrder(base: CellId[], editor: CellId[], host: CellId[]) {
  if (Equal.equals(editor, host) || Equal.equals(host, base)) return editor;
  if (Equal.equals(editor, base)) return host;

  // We can preserve editor moves and deletions if the host only inserted cells.
  const known = new Set(base);
  const existing = host.filter((id) => known.has(id));
  if (!Equal.equals(existing, base)) return undefined;
  const retained = new Set(editor);
  const remaining: CellId[] = [];
  for (const id of host) {
    if (known.has(id)) {
      if (retained.has(id)) remaining.push(id);
    } else {
      if (retained.has(id)) return undefined;
      remaining.push(id);
    }
  }
  return insertHostCells(editor, remaining);
}

function byId(cells: Cells) {
  return new Map(cells.map((cell) => [cell.id, editable(cell)]));
}

/**
 * Plans one operation from three snapshots in display order.
 *
 * Supply a unique ID per cell and preserve it across moves. The planner
 * applies incoming changes first so a later replacement includes fields
 * edited by another client. A conflict holds back the entire batch.
 */
export function plan(base: Cells, editor: Cells, host: HostRevision): Decision {
  const previous = byId(base);
  const local = byId(editor);
  const remote = byId(host.cells);
  if (
    previous.size !== base.length ||
    local.size !== editor.length ||
    remote.size !== host.cells.length
  ) {
    return Decision.Conflict({ reason: Conflict.Order() });
  }
  const merged = new Map<CellId, Cell>();
  for (const id of new Set([
    ...previous.keys(),
    ...local.keys(),
    ...remote.keys(),
  ])) {
    const result = mergeCell(
      id,
      previous.get(id),
      local.get(id),
      remote.get(id),
    );
    if (Result.isFailure(result)) {
      return Decision.Conflict({ reason: result.failure });
    }
    if (result.success) merged.set(id, result.success);
  }

  const order = mergeOrder(
    [...previous.keys()],
    [...local.keys()],
    [...remote.keys()],
  );
  if (!order) return Decision.Conflict({ reason: Conflict.Order() });
  const cells: Cell[] = [];
  for (const id of order) {
    const cell = merged.get(id);
    if (!cell) {
      return Decision.Conflict({ reason: Conflict.Presence({ cellId: id }) });
    }
    cells.push(cell);
  }
  if (!Equal.equals(cells, [...local.values()])) {
    return Decision.ApplyToEditor({
      cells,
      baseOnSuccess: [...remote.values()],
    });
  }
  const changes = planCellEdit(
    host.cells,
    cells,
    host.document.order_etag,
    new Set(remote.keys()),
  );
  return changes.length
    ? Decision.SubmitToHost({ changes, baseOnSuccess: cells })
    : Decision.Ready({ base: cells });
}
