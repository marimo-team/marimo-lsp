import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Equal, HashMap, Option } from "effect";

type CellId = typeof Schemas.CellId.Type;

/**
 * The document and its cells at one host version.
 *
 * Read cells in `document.order`. Unchanged cells can have an earlier
 * version than the document.
 */
export interface Revision {
  readonly document: typeof Schemas.Document.Type;
  readonly cells: HashMap.HashMap<CellId, typeof Schemas.Cell.Type>;
}

/** A cell supplied by the editor with an optional name and configuration. */
export const LocalCell = Schemas.CellInput;
export type LocalCell = typeof LocalCell.Type;

/**
 * Builds one host edit from cells in editor order.
 *
 * Only a missing ID in `declared` counts as a deletion. The kernel can
 * receive a run before the editor sees a Python insertion. Reconciliation
 * has already considered every host cell, so it passes all host IDs.
 */
export function planCellEdit(
  host: Revision,
  incoming: readonly LocalCell[],
  declared: ReadonlySet<CellId>,
) {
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

    const old = Option.getOrUndefined(HashMap.get(host.cells, id));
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

  for (const id of host.document.order) {
    if (declared.has(id) && !retained.has(id)) {
      const { etag } = HashMap.getUnsafe(host.cells, id);
      changes.push({ kind: "delete_cell", id, base_etag: etag });
    } else {
      remaining.push(id);
    }
  }

  // Creates append and deletes close the gap. Request only the remaining moves.
  const merged = insertHostCells(order, remaining);
  const orderEtag = host.document.order_etag;
  if (!Equal.equals([...remaining, ...created], merged)) {
    changes.push({ kind: "set_order", order: merged, base_etag: orderEtag });
  }
  return changes;
}

/**
 * Keeps each insertion before the next surviving cell, or at the end.
 *
 * Exclude deletions from `hostOrder`. For example, if the host inserts X
 * between A and B while the editor moves B first, the order is X, B, A.
 */
export function insertHostCells(
  editorOrder: readonly CellId[],
  hostOrder: readonly CellId[],
): readonly CellId[] {
  const editorIds = new Set(editorOrder);
  const before = new Map<CellId, CellId[]>();
  let pending: CellId[] = [];

  for (const id of hostOrder) {
    if (!editorIds.has(id)) {
      pending.push(id);
    } else if (pending.length > 0) {
      before.set(id, pending);
      pending = [];
    }
  }

  return [
    ...editorOrder.flatMap((id) => [...(before.get(id) ?? []), id]),
    ...pending,
  ];
}
