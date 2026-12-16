import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Equal } from "effect";

type CellId = typeof Schemas.CellId.Type;
type CellInput = typeof Schemas.CellInput.Type;

/** The host revision has an etag and normalized metadata for every cell. */
type HostCell = Pick<
  typeof Schemas.Cell.Type,
  "id" | "etag" | "name" | "config"
> & {
  readonly code: string;
};

/**
 * Plans one atomic edit against the last confirmed revision.
 *
 * The editor knows every cell in its base revision. Python can also create
 * cells that the host has yet to receive. Keep those cells in place until
 * the host includes them in a revision it sends back to Python.
 *
 * @param previous Cells in the order last confirmed by the receiving host.
 * @param incoming Cells in desired order.
 * @param orderEtag Order tag from the same revision as `previous`.
 * @param declaredIds IDs the caller may delete when absent from `incoming`.
 * @returns Changes to submit together, or an empty array when the cells already match.
 */
export function planCellEdit(
  previous: readonly HostCell[],
  incoming: readonly CellInput[],
  orderEtag: string,
  declaredIds: ReadonlySet<CellId>,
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
    if (retained.has(id) || !declaredIds.has(id)) remaining.push(id);
    else changes.push({ kind: "delete_cell", id, base_etag: etag });
  }
  // Keep runtime-created cells before their next surviving editor anchor.
  // The editor may still be applying their insertion when it submits a run.
  const before = new Map<CellId, CellId[]>();
  let unanchored: CellId[] = [];
  for (const { id } of previous) {
    if (retained.has(id)) {
      before.set(id, unanchored);
      unanchored = [];
    } else if (!declaredIds.has(id)) unanchored.push(id);
  }
  const merged = [
    ...order.flatMap((id) => [...(before.get(id) ?? []), id]),
    ...unanchored,
  ];
  // Creates append and deletes close the gap. Request only the remaining moves.
  if (!Equal.equals([...remaining, ...created], merged)) {
    changes.push({ kind: "set_order", order: merged, base_etag: orderEtag });
  }
  return changes;
}
