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
 * Plans one atomic edit for the extension's private marimo host. VS Code owns
 * the open notebook and supplies its cells in editor order (`incoming`).
 * The host needs its own copy to run them. `previous` is the list of cells
 * it last confirmed, in host order.
 *
 * Python can insert a cell just before a run, so a cell in `previous` may
 * be missing from `incoming` even though the editor never deleted it.
 * `declared` holds the ids of the editor's cells for this host. Only those
 * cells can be deleted, including the blank cell the editor takes over at
 * startup.
 *
 * Returns the changes to submit together, or an empty array if none are
 * needed. A reorder uses `orderEtag` from the same revision as `previous`
 * so the host can reject it if the order has since changed.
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
  // Keep runtime-created cells before their next surviving editor anchor.
  // The editor may still be applying their insertion when it submits a run.
  const before = new Map<CellId, CellId[]>();
  let unanchored: CellId[] = [];
  for (const { id } of previous) {
    if (retained.has(id)) {
      before.set(id, unanchored);
      unanchored = [];
    } else if (!declared.has(id)) unanchored.push(id);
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

/**
 * Match incoming cells to previous cells by source so a reload keeps their IDs
 * and outputs. Ported from marimo's `cell_matching` so a reload in VS Code
 * pairs cells the way marimo's file watcher does.
 *
 *   pass 1  exact source, nearest previous cell wins for duplicates
 *   pass 2  leftovers paired by minimum total prefix/suffix edit distance,
 *           ties broken by how far a cell would move
 *
 * Leftovers are always paired. A wrong pair shows a stale output until the
 * next run. A missed pair gives the cell a new kernel ID and invalidates its
 * dependents.
 *
 * Returns the previous index for each incoming index, `undefined` if new.
 */
export function matchCells(
  previous: readonly string[],
  incoming: readonly string[],
): ReadonlyArray<number | undefined> {
  const result = new Array<number | undefined>(incoming.length).fill(undefined);

  const previousBySource = new Map<string, number[]>();
  previous.forEach((source, index) => {
    const indices = previousBySource.get(source);
    if (indices) indices.push(index);
    else previousBySource.set(source, [index]);
  });

  incoming.forEach((source, index) => {
    const candidates = previousBySource.get(source);
    if (candidates?.length) result[index] = popNearest(candidates, index);
  });

  const claimed = new Set(result);
  const leftPrevious = previous
    .map((_, index) => index)
    .filter((index) => !claimed.has(index));
  const leftIncoming = incoming
    .map((_, index) => index)
    .filter((index) => result[index] === undefined);
  if (leftPrevious.length === 0 || leftIncoming.length === 0) return result;

  // Zero-cost padding squares the matrix without affecting real pairs.
  const n = Math.max(leftPrevious.length, leftIncoming.length);
  // Position only breaks ties. Trimming keeps a formatter pass a small edit.
  const tieScale = previous.length + incoming.length + 1;
  const cost = Array.from({ length: n }, (_, row) =>
    Array.from({ length: n }, (_, column) => {
      if (row >= leftPrevious.length || column >= leftIncoming.length) return 0;
      const p = leftPrevious[row];
      const q = leftIncoming[column];
      return (
        editDistance(previous[p].trim(), incoming[q].trim()) * tieScale +
        Math.abs(p - q)
      );
    }),
  );

  const assignment = assignMinimumCost(cost);
  leftPrevious.forEach((p, row) => {
    const column = assignment[row];
    if (column < leftIncoming.length) result[leftIncoming[column]] = p;
  });
  return result;
}

/** Remove and return the candidate index closest to `index`, preferring the lower index on ties. */
function popNearest(candidates: number[], index: number): number {
  let best = 0;
  for (let i = 1; i < candidates.length; i++) {
    if (Math.abs(candidates[i] - index) < Math.abs(candidates[best] - index)) {
      best = i;
    }
  }
  return candidates.splice(best, 1)[0];
}

/** Characters outside the common prefix and non-overlapping suffix. */
function editDistance(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  return a.length + b.length - 2 * (prefix + suffix);
}

/** Kuhn-Munkres minimum-cost assignment. Returns the column for each row. */
function assignMinimumCost(cost: ReadonlyArray<ReadonlyArray<number>>) {
  const n = cost.length;
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(n + 1).fill(0);
  const rowOfColumn = new Array<number>(n + 1).fill(0);
  const way = new Array<number>(n + 1).fill(0);

  for (let row = 1; row <= n; row++) {
    rowOfColumn[0] = row;
    let column = 0;
    const minv = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(n + 1).fill(false);
    do {
      used[column] = true;
      const current = rowOfColumn[column];
      let delta = Number.POSITIVE_INFINITY;
      let next = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const reduced = cost[current - 1][j - 1] - u[current] - v[j];
        if (reduced < minv[j]) {
          minv[j] = reduced;
          way[j] = column;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          next = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[rowOfColumn[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      column = next;
    } while (rowOfColumn[column] !== 0);
    do {
      const previousColumn = way[column];
      rowOfColumn[column] = rowOfColumn[previousColumn];
      column = previousColumn;
    } while (column !== 0);
  }

  const columnOfRow = new Array<number>(n).fill(-1);
  for (let j = 1; j <= n; j++) {
    if (rowOfColumn[j] !== 0) columnOfRow[rowOfColumn[j] - 1] = j - 1;
  }
  return columnOfRow;
}
