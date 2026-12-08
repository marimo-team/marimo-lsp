/** Plan one atomic edit against the host's cells in document order. */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Equal } from "effect";

import { matchCells } from "../notebook/matchCells.ts";

type CellId = typeof Schemas.CellId.Type;
type HostCell = Pick<
  typeof Schemas.Cell.Type,
  "id" | "name" | "config" | "etag"
> & { readonly code: string };
type LocalCell = Omit<typeof Schemas.CellInput.Type, "id"> & {
  /** Previously synced identity, or the protocol's reserved setup cell. */
  readonly id?: CellId;
};

export function syncCells(
  previous: readonly HostCell[],
  incoming: readonly LocalCell[],
  orderEtag: string,
  newId: () => CellId,
) {
  const known = new Set(incoming.map((cell) => cell.id));
  const candidates = previous.filter(
    (cell) => !known.has(cell.id) && cell.id !== "setup",
  );
  const unknown = incoming.filter((cell) => cell.id === undefined);
  const matches = matchCells(
    candidates.map((cell) => cell.code),
    unknown.map((cell) => cell.code),
  );

  const byId = new Map(previous.map((cell) => [cell.id, cell]));
  const changes: Array<typeof Schemas.Change.Type> = [];
  const created: CellId[] = [];
  let nextMatch = 0;
  const order = incoming.map((local) => {
    const match = local.id === undefined ? matches[nextMatch++] : undefined;
    const id =
      local.id ?? (match === undefined ? newId() : candidates[match].id);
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
    return id;
  });

  const retained = new Set(order);
  const remaining: CellId[] = [];
  for (const { id, etag } of previous) {
    if (retained.has(id)) remaining.push(id);
    else changes.push({ kind: "delete_cell", id, base_etag: etag });
  }
  // Creates append and deletes close the gap. Request only the remaining moves.
  if (!Equal.equals([...remaining, ...created], order)) {
    changes.push({ kind: "set_order", order, base_etag: orderEtag });
  }
  return { order, changes };
}
