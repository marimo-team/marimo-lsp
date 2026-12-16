import { assert, describe, expect, it } from "@effect/vitest";
import { CellId, Etag } from "@marimo-team/host-protocol/Schemas";

import * as Reconcile from "../../../src/binding/notebook/Reconcile.ts";

function cell(id: string, code = id): Reconcile.Cell {
  return {
    id: CellId.make(id),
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

function host(...cells: Reconcile.Cell[]): Reconcile.HostRevision {
  return {
    document: {
      order_etag: Etag.make(JSON.stringify(cells.map(({ id }) => id))),
    },
    cells: cells.map((cell) => ({
      ...cell,
      etag: Etag.make(JSON.stringify(cell)),
    })),
  };
}

const a = cell("a", "x = 1");
const b = cell("b", "y = 1");
const c = cell("c", "z = 1");
const editedA = cell("a", "x = 2");
const editedB = cell("b", "y = 2");

describe("Reconcile.plan", () => {
  it("picks up an unseen edit to B after the host accepts the edit to A", () => {
    const base = [a, b];
    const editor = [editedA, b];
    const initial = host(a, b);
    const first = Reconcile.plan(base, editor, initial);
    assert(first._tag === "SubmitToHost");
    expect(first.changes).toEqual([
      { kind: "replace_cell", cell: editedA, base_etag: initial.cells[0].etag },
    ]);

    // B changed before the host accepted A. The editor still shows the old B.
    const latest = host(editedA, editedB);
    const next = Reconcile.plan(first.baseOnSuccess, editor, latest);
    assert(next._tag === "ApplyToEditor");
    expect(next.cells).toEqual([editedA, editedB]);
    expect(Reconcile.plan(next.baseOnSuccess, next.cells, latest)).toEqual({
      _tag: "Ready",
      base: [editedA, editedB],
    });
  });

  it("sends only A after applying an incoming change to B", () => {
    const latest = host(a, editedB);
    const incoming = Reconcile.plan([a, b], [editedA, b], latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([editedA, editedB]);
    const next = Reconcile.plan(incoming.baseOnSuccess, incoming.cells, latest);
    assert(next._tag === "SubmitToHost");
    expect(next.changes).toEqual([
      { kind: "replace_cell", cell: editedA, base_etag: latest.cells[0].etag },
    ]);
  });

  it("retries a stale edit with the host's new name and etag", () => {
    const base = [a];
    const editor = [editedA];
    const initial = host(a);
    const proposed = Reconcile.plan(base, editor, initial);
    assert(proposed._tag === "SubmitToHost");
    expect(proposed.changes[0]).toMatchObject({
      base_etag: initial.cells[0].etag,
    });

    // A rename invalidated our etag. On rejection the caller keeps the original base.
    const latest = host({ ...a, name: "init" });
    const incoming = Reconcile.plan(base, editor, latest);
    assert(incoming._tag === "ApplyToEditor");
    const retry = Reconcile.plan(
      incoming.baseOnSuccess,
      incoming.cells,
      latest,
    );
    assert(retry._tag === "SubmitToHost");
    expect(retry.changes).toEqual([
      {
        kind: "replace_cell",
        cell: { ...editedA, name: "init" },
        base_etag: latest.cells[0].etag,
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
          base_etag: accepted.cells[0].etag,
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
    const merged = {
      ...local,
      code: remote.code,
      config: { ...local.config, hide_code: true },
    };
    const latest = host(remote);
    const incoming = Reconcile.plan([a], [local], latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([merged]);
    const outgoing = Reconcile.plan(
      incoming.baseOnSuccess,
      incoming.cells,
      latest,
    );
    assert(outgoing._tag === "SubmitToHost");
    expect(outgoing.changes).toEqual([
      { kind: "replace_cell", cell: merged, base_etag: latest.cells[0].etag },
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
    const current = cell("a", "x = 2\nx");
    expect(
      Reconcile.plan([a], [cell("a", "x = 2\r\nx")], host(current)),
    ).toEqual({
      _tag: "Ready",
      base: [current],
    });
  });

  it("combines an editor move with a host edit without replacing the moved cell", () => {
    const latest = host(editedA, b);
    const incoming = Reconcile.plan([a, b], [b, a], latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([b, editedA]);
    const next = Reconcile.plan(incoming.baseOnSuccess, incoming.cells, latest);
    assert(next._tag === "SubmitToHost");
    expect(next.changes).toEqual([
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
    const latest = host(a, x, b, y, c, z);
    const incoming = Reconcile.plan([a, b, c], [c, a], latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([x, y, c, a, z]);
    const next = Reconcile.plan(incoming.baseOnSuccess, incoming.cells, latest);
    assert(next._tag === "SubmitToHost");
    expect(next.changes).toEqual([
      { kind: "delete_cell", id: b.id, base_etag: latest.cells[2].etag },
      {
        kind: "set_order",
        order: ["x", "y", "c", "a", "z"],
        base_etag: latest.document.order_etag,
      },
    ]);
  });

  it("treats a paste with identical source and a fresh ID as a creation", () => {
    const copy = cell("copy", a.code);
    const next = Reconcile.plan([a], [a, copy], host(a));
    assert(next._tag === "SubmitToHost");
    expect(next.changes).toEqual([{ kind: "create_cell", cell: copy }]);
  });

  it("accepts a host deletion without sending it back", () => {
    const incoming = Reconcile.plan([a, b], [a, b], host(b));
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([b]);
    expect(
      Reconcile.plan(incoming.baseOnSuccess, incoming.cells, host(b))._tag,
    ).toBe("Ready");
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
