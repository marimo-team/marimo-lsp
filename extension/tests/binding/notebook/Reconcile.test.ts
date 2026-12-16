import { assert, describe, expect, it } from "@effect/vitest";
import { HashMap } from "effect";

import * as Reconcile from "../../../src/binding/notebook/Reconcile.ts";
import type { Revision } from "../../../src/host/notebook/Revision.ts";
import { cell, host } from "../../lib/Revision.ts";

function applyIncomingAndPlanEdit(
  base: readonly Reconcile.Cell[],
  editor: readonly Reconcile.Cell[],
  latest: Revision,
) {
  const incoming = Reconcile.plan(base, editor, latest);
  assert(incoming._tag === "ApplyToEditor");

  const outgoing = Reconcile.plan(
    incoming.baseOnSuccess,
    incoming.cells,
    latest,
  );
  assert(outgoing._tag === "SubmitToHost");

  return { cells: incoming.cells, changes: outgoing.changes };
}

const a = cell("a", "x = 1");
const b = cell("b", "y = 1");
const c = cell("c", "z = 1");
const editedA = cell("a", "x = 2");
const editedB = cell("b", "y = 2");

describe("Reconcile.plan", () => {
  it("keeps the draft intact when the host withholds a cell's source", () => {
    const latest = host(a);
    const cells = HashMap.modify(latest.cells, a.id, (record) => ({
      ...record,
      code: null,
    }));

    expect(Reconcile.plan([a], [editedA], { ...latest, cells })).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.SourceUnavailable({ cellId: a.id }),
    });
  });

  it("never treats a missing cell record as a deletion", () => {
    const latest = host(a, b);
    const cells = HashMap.remove(latest.cells, a.id);

    expect(Reconcile.plan([a, b], [a, b], { ...latest, cells })).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  });

  it("picks up an unseen edit to B after the host accepts the edit to A", () => {
    const editor = [editedA, b];
    const submitted = Reconcile.plan([a, b], editor, host(a, b));
    assert(submitted._tag === "SubmitToHost");

    // B changed before the host accepted A. The editor still shows the old B.
    const latest = host(editedA, editedB);
    const incoming = Reconcile.plan(submitted.baseOnSuccess, editor, latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([editedA, editedB]);

    const next = Reconcile.plan(incoming.baseOnSuccess, incoming.cells, latest);
    expect(next._tag).toBe("Ready");
  });

  it("submits only the edit to A after another client edits B and deletes C", () => {
    const base = [a, b, c];
    const editor = [editedA, b, c];
    const latest = host(a, editedB);

    const { cells, changes } = applyIncomingAndPlanEdit(base, editor, latest);

    expect(cells).toEqual([editedA, editedB]);
    expect(changes).toEqual([
      {
        kind: "replace_cell",
        cell: editedA,
        base_etag: HashMap.getUnsafe(latest.cells, a.id).etag,
      },
    ]);
  });

  it("preserves typing and undo while waiting for the host to accept an edit", () => {
    const sent = Reconcile.plan([a], [editedA], host(a));
    assert(sent._tag === "SubmitToHost");

    const accepted = host(editedA);
    for (const current of [cell("a", "x = 3"), a]) {
      const next = Reconcile.plan(sent.baseOnSuccess, [current], accepted);
      assert(next._tag === "SubmitToHost");

      expect(next.changes).toEqual([
        {
          kind: "replace_cell",
          cell: current,
          base_etag: HashMap.getUnsafe(accepted.cells, a.id).etag,
        },
      ]);
    }
  });

  it("keeps a local rename and config change when the host edits the same cell", () => {
    const local = {
      ...a,
      name: "init",
      config: { ...a.config, disabled: true },
    };

    const remote = {
      ...editedA,
      config: { ...a.config, hide_code: true },
    };

    const latest = host(remote);
    const { cells, changes } = applyIncomingAndPlanEdit([a], [local], latest);

    expect(cells).toEqual([
      {
        ...editedA,
        name: "init",
        config: { ...a.config, disabled: true, hide_code: true },
      },
    ]);
    expect(changes).toEqual([
      {
        kind: "replace_cell",
        cell: cells[0],
        base_etag: HashMap.getUnsafe(latest.cells, a.id).etag,
      },
    ]);
  });

  it("stops the entire batch when two clients change the same source", () => {
    const base = [a, b];
    const editor = [editedA, editedB];
    const remote = cell("a", "x = 3");

    expect(Reconcile.plan(base, editor, host(remote, b))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Field({ cellId: a.id, field: "code" }),
    });
  });

  it("identifies the configuration field both clients changed", () => {
    const local = { ...a, config: { ...a.config, column: 1 } };
    const remote = { ...a, config: { ...a.config, column: 2 } };

    expect(Reconcile.plan([a], [local], host(remote))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Field({ cellId: a.id, field: "column" }),
    });
  });

  it("recognizes the same change on both sides after normalizing line endings", () => {
    const editor = cell("a", "x = 2\r\nx");
    const accepted = cell("a", "x = 2\nx");

    const decision = Reconcile.plan([a], [editor], host(accepted));

    expect(decision).toEqual({ _tag: "Ready", base: [accepted] });
  });

  it("combines an editor move with a host edit without replacing the moved cell", () => {
    const latest = host(editedA, b);

    const { cells, changes } = applyIncomingAndPlanEdit([a, b], [b, a], latest);

    expect(cells).toEqual([b, editedA]);
    expect(changes).toEqual([
      {
        kind: "set_order",
        order: [b.id, a.id],
        base_etag: latest.document.order_etag,
      },
    ]);
  });

  it("keeps host insertions before the next surviving cell during a move and deletion", () => {
    const x = cell("x");
    const y = cell("y");
    const z = cell("z");
    const base = [a, b, c];
    const editor = [c, a];
    const latest = host(a, x, b, y, c, z);

    const { cells, changes } = applyIncomingAndPlanEdit(base, editor, latest);

    expect(cells).toEqual([x, y, c, a, z]);
    expect(changes).toEqual([
      {
        kind: "delete_cell",
        id: b.id,
        base_etag: HashMap.getUnsafe(latest.cells, b.id).etag,
      },
      {
        kind: "set_order",
        order: [x.id, y.id, c.id, a.id, z.id],
        base_etag: latest.document.order_etag,
      },
    ]);
  });

  it("keeps a pasted copy independent when another client edits the original", () => {
    const copy = cell("copy", a.code);
    const latest = host(editedA);

    const { cells, changes } = applyIncomingAndPlanEdit([a], [a, copy], latest);

    expect(cells).toEqual([editedA, copy]);
    expect(changes).toEqual([{ kind: "create_cell", cell: copy }]);
  });

  it("reports a conflict when one side deletes a cell the other edits", () => {
    const conflict = {
      _tag: "Conflict",
      reason: Reconcile.Conflict.Presence({ cellId: a.id }),
    };

    expect(Reconcile.plan([a], [], host(editedA))).toEqual(conflict);
    expect(Reconcile.plan([a], [editedA], host())).toEqual(conflict);
  });

  it("reports incompatible moves", () => {
    expect(Reconcile.plan([a, b, c], [b, a, c], host(a, c, b))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  });

  it("reports a conflict when both sides insert the same cell at different positions", () => {
    expect(Reconcile.plan([a], [a, b], host(b, a))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  });

  it("refuses to collapse two editor cells with the same ID", () => {
    expect(Reconcile.plan([a], [a, editedA], host(a))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  });
});
