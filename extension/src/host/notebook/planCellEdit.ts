import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Equal, Schema } from "effect";

type CellId = typeof Schemas.CellId.Type;
export const LocalCell = Schema.Struct({
  ...Schemas.CellInput.fields,
  id: Schemas.CellId,
});
export type LocalCell = typeof LocalCell.Type;

/** The host revision has an etag and normalized metadata for every cell. */
type HostCell = Pick<
  typeof Schemas.Cell.Type,
  "id" | "etag" | "name" | "config"
> & {
  readonly code: string;
};

/**
 * Plans the atomic edit that brings the kernel's confirmed cells up to date with VS Code.
 *
 * Python can insert a cell before VS Code sees it. Only IDs the editor has
 * declared, including the initial blank cell, are eligible for deletion.
 *
 * @param previous Cells in the order last confirmed by the kernel.
 * @param incoming Cells in editor order.
 * @param orderEtag Order tag from the same revision as `previous`.
 * @param declared Cell IDs the editor has claimed on this connection.
 * @returns Changes to submit together, or an empty array when the cells already match.
 */
export function planCellEdit(
  previous: readonly HostCell[],
  incoming: readonly LocalCell[],
  orderEtag: string,
  declared: ReadonlySet<CellId>,
) {
  const byId = new Map(previous.map((cell) => [cell.id, cell]));
  const changes: Array<typeof Schemas.Change.Type> = [];
  const created: CellId[] = [];
  const order: CellId[] = [];
  for (const local of incoming) {
    const { id } = local;
    const cell = {
      id,
      code: local.code,
      name: local.name ?? "_",
      config: {
        column: null,
        disabled: false,
        hide_code: false,
        expand_output: false,
        ...local.config,
      },
    };
    const old = byId.get(id);
    if (!old) {
      changes.push({ kind: "create_cell", cell });
      created.push(id);
    } else if (
      old.code !== cell.code ||
      old.name !== cell.name ||
      !Equal.equals(old.config, cell.config)
    ) {
      changes.push({ kind: "replace_cell", cell, base_etag: old.etag });
    }
    order.push(id);
  }

  const retained = new Set(order);
  const remaining: CellId[] = [];
  for (const { id, etag } of previous) {
    if (retained.has(id) || !declared.has(id)) remaining.push(id);
    else changes.push({ kind: "delete_cell", id, base_etag: etag });
  }
  // A run can arrive before the editor has applied a Python insertion.
  const merged = insertHostCells(order, remaining);
  // Creates append and deletes close the gap. Request only the remaining moves.
  if (!Equal.equals([...remaining, ...created], merged)) {
    changes.push({ kind: "set_order", order: merged, base_etag: orderEtag });
  }
  return changes;
}

/**
 * Places each host insertion before the next surviving cell in editor order.
 *
 * Pass the host order after removing deleted cells. Insertions with no
 * surviving cell after them go at the end, in their original order.
 */
export function insertHostCells(
  editor: readonly CellId[],
  remaining: readonly CellId[],
): CellId[] {
  const retained = new Set(editor);
  const before = new Map<CellId, CellId[]>();
  let pending: CellId[] = [];
  for (const id of remaining) {
    if (!retained.has(id)) {
      pending.push(id);
    } else if (pending.length) {
      before.set(id, pending);
      pending = [];
    }
  }
  return [
    ...editor.flatMap((id) => [...(before.get(id) ?? []), id]),
    ...pending,
  ];
}
