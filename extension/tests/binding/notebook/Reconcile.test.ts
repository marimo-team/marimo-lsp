import { assert, describe, expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { HashMap } from "effect";

import * as Reconcile from "../../../src/binding/notebook/Reconcile.ts";
import type { Revision } from "../../../src/host/notebook/planCellEdit.ts";
import { makeRevision } from "../../lib/makeRevision.ts";

function makeCell(id: string, code = id): Reconcile.Cell {
  return {
    id: Schemas.CellId.make(id),
    code,
    name: "_",
    config: {
      column: null,
      disabled: false,
      hide_code: false,
      expand_output: false,
    },
  };
}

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

function etag(revision: Revision, cell: Reconcile.Cell) {
  return HashMap.getUnsafe(revision.cells, cell.id).etag;
}

const a = makeCell("a", "x = 1");
const b = makeCell("b", "y = 1");
const c = makeCell("c", "z = 1");
const editedA = { ...a, code: "x = 2" };
const editedB = { ...b, code: "y = 2" };

describe("Reconcile.plan", () => {
  it("keeps the draft intact when the host withholds a cell's source", () => {
    const latest = makeRevision(a);
    const cells = HashMap.modify(latest.cells, a.id, (record) => ({
      ...record,
      code: null,
    }));

    expect(Reconcile.plan([a], [editedA], { ...latest, cells })).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.SourceUnavailable({ cellId: a.id }),
    });
  });

  it("applies an edit that clears a cell without deleting it", () => {
    const empty = { ...a, code: "" };
    const next = Reconcile.plan([a], [a], makeRevision(empty));

    assert(next._tag === "ApplyToEditor");
    expect(next.cells).toEqual([empty]);
  });

  it("rejects a missing record even when the cell count matches the order", () => {
    const { document } = makeRevision(a, b);
    const { cells } = makeRevision(b, c);

    expect(Reconcile.plan([a, b], [a, b], { document, cells })).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  });

  it("picks up an unseen edit to B after the host accepts the edit to A", () => {
    const editor = [editedA, b];
    const submitted = Reconcile.plan([a, b], editor, makeRevision(a, b));
    assert(submitted._tag === "SubmitToHost");

    // B changed before the host accepted A. The editor still shows the old B.
    const latest = makeRevision(editedA, editedB);
    const incoming = Reconcile.plan(submitted.baseOnSuccess, editor, latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([editedA, editedB]);

    const next = Reconcile.plan(incoming.baseOnSuccess, incoming.cells, latest);
    expect(next._tag).toBe("Ready");
  });

  it("submits only the edit to A after another client edits B and deletes C", () => {
    const base = [a, b, c];
    const editor = [editedA, b, c];
    const latest = makeRevision(a, editedB);

    const { cells, changes } = applyIncomingAndPlanEdit(base, editor, latest);

    expect(cells).toEqual([editedA, editedB]);
    expect(changes).toEqual([
      { kind: "replace_cell", cell: editedA, base_etag: etag(latest, a) },
    ]);
  });

  it("preserves typing and undo while waiting for the host to accept an edit", () => {
    const sent = Reconcile.plan([a], [editedA], makeRevision(a));
    assert(sent._tag === "SubmitToHost");

    const accepted = makeRevision(editedA);
    for (const current of [{ ...a, code: "x = 3" }, a]) {
      const next = Reconcile.plan(sent.baseOnSuccess, [current], accepted);
      assert(next._tag === "SubmitToHost");

      expect(next.changes).toEqual([
        { kind: "replace_cell", cell: current, base_etag: etag(accepted, a) },
      ]);
    }
  });

  it("keeps a local rename and config change when the host edits the same cell", () => {
    const local = {
      ...a,
      name: "init",
      config: { ...a.config, disabled: true },
    };
    const latest = makeRevision({
      ...editedA,
      config: { ...a.config, hide_code: true },
    });

    const { cells, changes } = applyIncomingAndPlanEdit([a], [local], latest);

    expect(cells).toEqual([
      {
        ...editedA,
        name: "init",
        config: { ...a.config, disabled: true, hide_code: true },
      },
    ]);
    expect(changes).toEqual([
      { kind: "replace_cell", cell: cells[0], base_etag: etag(latest, a) },
    ]);
  });

  it("stops the entire batch when two clients change the same source", () => {
    const latest = makeRevision({ ...a, code: "x = 3" }, b);

    expect(Reconcile.plan([a, b], [editedA, editedB], latest)).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Field({ cellId: a.id, field: "code" }),
    });
  });

  it("identifies the configuration field both clients changed", () => {
    const local = { ...a, config: { ...a.config, column: 1 } };
    const remote = { ...a, config: { ...a.config, column: 2 } };

    expect(Reconcile.plan([a], [local], makeRevision(remote))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Field({ cellId: a.id, field: "column" }),
    });
  });

  it("recognizes the same change on both sides after normalizing line endings", () => {
    const editor = { ...a, code: "x = 2\r\nx" };
    const accepted = { ...a, code: "x = 2\nx" };

    expect(Reconcile.plan([a], [editor], makeRevision(accepted))).toEqual({
      _tag: "Ready",
      base: [accepted],
    });
  });

  it("combines an editor move with a host edit without replacing the moved cell", () => {
    const latest = makeRevision(editedA, b);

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
    const x = makeCell("x");
    const y = makeCell("y");
    const z = makeCell("z");
    const base = [a, b, c];
    const editor = [c, a];
    const latest = makeRevision(a, x, b, y, c, z);

    const { cells, changes } = applyIncomingAndPlanEdit(base, editor, latest);

    expect(cells).toEqual([x, y, c, a, z]);
    expect(changes).toEqual([
      { kind: "delete_cell", id: b.id, base_etag: etag(latest, b) },
      {
        kind: "set_order",
        order: [x.id, y.id, c.id, a.id, z.id],
        base_etag: latest.document.order_etag,
      },
    ]);
  });

  it("keeps a pasted copy independent when another client edits the original", () => {
    const copy = { ...a, id: Schemas.CellId.make("copy") };
    const latest = makeRevision(editedA);

    const { cells, changes } = applyIncomingAndPlanEdit([a], [a, copy], latest);

    expect(cells).toEqual([editedA, copy]);
    expect(changes).toEqual([{ kind: "create_cell", cell: copy }]);
  });

  it("reports a conflict when one side deletes a cell the other edits", () => {
    const conflict = {
      _tag: "Conflict",
      reason: Reconcile.Conflict.Presence({ cellId: a.id }),
    };

    expect(Reconcile.plan([a], [], makeRevision(editedA))).toEqual(conflict);
    expect(Reconcile.plan([a], [editedA], makeRevision())).toEqual(conflict);
  });

  it.each([
    ["incompatible moves", [a, b, c], [b, a, c], [a, c, b]],
    ["a shared insertion at different positions", [a], [a, b], [b, a]],
    ["duplicate editor IDs", [a], [a, editedA], [a]],
  ])("reports an order conflict for %s", (_, base, editor, remote) => {
    expect(Reconcile.plan(base, editor, makeRevision(...remote))).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  });
});
