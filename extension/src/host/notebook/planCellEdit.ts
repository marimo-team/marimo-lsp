/**
 * Translates changes to cell content and order into a single host edit.
 * @module
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Equal, Schema } from "effect";

type CellId = typeof Schemas.CellId.Type;
type Change = typeof Schemas.Change.Type;
type Etag = typeof Schemas.Etag.Type;

/** A cell supplied by the editor with an optional name and configuration. */
export const LocalCell = Schema.Struct({
  ...Schemas.CellInput.fields,
  id: Schemas.CellId,
});
export type LocalCell = typeof LocalCell.Type;

/** The host must expose the source of every cell being compared. */
type HostCell = Pick<
  typeof Schemas.Cell.Type,
  "id" | "etag" | "name" | "config"
> & {
  readonly code: string;
};

/**
 * Returns the changes to submit together in one `Edit` request.
 *
 * A missing cell means deletion only if its ID is in `knownIds`. During
 * kernel sync, Python may have inserted cells the editor has yet to see.
 * After reconciliation, the caller has considered every host cell and
 * can pass all host IDs.
 *
 * @param host Cells in display order from one host revision.
 * @param editor Proposed cells in display order.
 * @param orderEtag The `order_etag` from the same revision as `host`.
 * @param knownIds Cell IDs the caller can safely delete by omission.
 * @returns The ordered changes, or an empty array if no edit is needed.
 */
export function planCellEdit(
  host: readonly HostCell[],
  editor: readonly LocalCell[],
  orderEtag: Etag,
  knownIds: ReadonlySet<CellId>,
): readonly Change[] {
  const hostById = new Map(host.map((cell) => [cell.id, cell]));
  const changes: Change[] = [];
  const createdIds: CellId[] = [];
  const editorOrder: CellId[] = [];

  for (const { id, code, name, config } of editor) {
    editorOrder.push(id);

    const cell = {
      id,
      code,
      name: name ?? "_",
      config: {
        column: null,
        disabled: false,
        hide_code: false,
        expand_output: false,
        ...config,
      },
    };

    const previous = hostById.get(id);
    if (!previous) {
      changes.push({ kind: "create_cell", cell });
      createdIds.push(id);
      continue;
    }

    if (
      previous.code !== cell.code ||
      previous.name !== cell.name ||
      !Equal.equals(previous.config, cell.config)
    ) {
      changes.push({ kind: "replace_cell", cell, base_etag: previous.etag });
    }
  }

  const editorIds = new Set(editorOrder);
  const remaining: CellId[] = [];

  for (const { id, etag } of host) {
    if (knownIds.has(id) && !editorIds.has(id)) {
      changes.push({ kind: "delete_cell", id, base_etag: etag });
    } else {
      remaining.push(id);
    }
  }

  // The host appends new cells. Only send set_order if a move is still needed.
  const order = insertHostCells(editorOrder, remaining);
  if (!Equal.equals([...remaining, ...createdIds], order)) {
    changes.push({ kind: "set_order", order, base_etag: orderEtag });
  }

  return changes;
}

/**
 * Inserts cells known only to the host into the editor's order.
 *
 * Omit deleted cells from `hostOrder`. Each insertion stays with the next
 * surviving cell in that order, even if the editor moved it. Trailing
 * insertions stay at the end.
 *
 * For example, host order `[A, X, B]` and editor order `[B, A]` give
 * `[X, B, A]`.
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
