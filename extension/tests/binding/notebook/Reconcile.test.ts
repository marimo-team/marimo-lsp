import { assert, expect } from "@effect/vitest";
import { Document } from "@marimo-team/host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, HashMap } from "effect";
import { Digest } from "effect/crypto";

import * as Reconcile from "../../../src/binding/notebook/Reconcile.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(Digest.layerWebCrypto);
const notebookId = Schemas.NotebookId.make("test");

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
  latest: Document.Document,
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

function etag(revision: Document.Document, cell: Reconcile.Cell) {
  return HashMap.getUnsafe(revision.cells, cell.id).etag;
}

const a = makeCell("a", "x = 1");
const b = makeCell("b", "y = 1");
const c = makeCell("c", "z = 1");
const editedA = { ...a, code: "x = 2" };
const editedB = { ...b, code: "y = 2" };

it.effect(
  "keeps the draft intact when the host withholds a cell's source",
  Effect.fn(function* () {
    const latest = yield* Document.make(notebookId, [a]);
    const cells = HashMap.modify(latest.cells, a.id, (record) => ({
      ...record,
      code: null,
    }));

    expect(Reconcile.plan([a], [editedA], { ...latest, cells })).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.SourceUnavailable({ cellId: a.id }),
    });
  }),
);

it.effect(
  "applies an edit that clears a cell without deleting it",
  Effect.fn(function* () {
    const empty = { ...a, code: "" };
    const latest = yield* Document.make(notebookId, [empty]);
    const next = Reconcile.plan([a], [a], latest);

    assert(next._tag === "ApplyToEditor");
    expect(next.cells).toEqual([empty]);
  }),
);

it.effect(
  "rejects a missing record even when the cell count matches the order",
  Effect.fn(function* () {
    const { record } = yield* Document.make(notebookId, [a, b]);
    const { cells } = yield* Document.make(notebookId, [b, c]);

    expect(Reconcile.plan([a, b], [a, b], { record, cells })).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  }),
);

it.effect(
  "picks up an unseen edit to B after the host accepts the edit to A",
  Effect.fn(function* () {
    const editor = [editedA, b];
    const initial = yield* Document.make(notebookId, [a, b]);
    const submitted = Reconcile.plan([a, b], editor, initial);
    assert(submitted._tag === "SubmitToHost");

    // B changed before the host accepted A. The editor still shows the old B.
    const other = yield* Document.apply(initial, [
      { kind: "replace_cell", cell: editedB, base_etag: etag(initial, b) },
    ]);
    const { document: latest } = yield* Document.apply(
      other.document,
      submitted.changes,
    );

    const incoming = Reconcile.plan(submitted.baseOnSuccess, editor, latest);
    assert(incoming._tag === "ApplyToEditor");
    expect(incoming.cells).toEqual([editedA, editedB]);

    const next = Reconcile.plan(incoming.baseOnSuccess, incoming.cells, latest);
    expect(next._tag).toBe("Ready");
  }),
);

it.effect(
  "submits only the edit to A after another client edits B and deletes C",
  Effect.fn(function* () {
    const base = [a, b, c];
    const editor = [editedA, b, c];
    const latest = yield* Document.make(notebookId, [a, editedB]);

    const { cells, changes } = applyIncomingAndPlanEdit(base, editor, latest);

    expect(cells).toEqual([editedA, editedB]);
    expect(changes).toEqual([
      { kind: "replace_cell", cell: editedA, base_etag: etag(latest, a) },
    ]);
  }),
);

it.effect(
  "preserves typing and undo while waiting for the host to accept an edit",
  Effect.fn(function* () {
    const initial = yield* Document.make(notebookId, [a]);
    const sent = Reconcile.plan([a], [editedA], initial);
    assert(sent._tag === "SubmitToHost");

    const { document: accepted } = yield* Document.apply(initial, sent.changes);
    for (const current of [{ ...a, code: "x = 3" }, a]) {
      const next = Reconcile.plan(sent.baseOnSuccess, [current], accepted);
      assert(next._tag === "SubmitToHost");

      expect(next.changes).toEqual([
        { kind: "replace_cell", cell: current, base_etag: etag(accepted, a) },
      ]);
    }
  }),
);

it.effect(
  "keeps a local rename and config change when the host edits the same cell",
  Effect.fn(function* () {
    const local = {
      ...a,
      name: "init",
      config: { ...a.config, disabled: true },
    };
    const latest = yield* Document.make(notebookId, [
      {
        ...editedA,
        config: { ...a.config, hide_code: true },
      },
    ]);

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
  }),
);

it.effect(
  "stops the entire batch when two clients change the same source",
  Effect.fn(function* () {
    const latest = yield* Document.make(notebookId, [
      { ...a, code: "x = 3" },
      b,
    ]);

    expect(Reconcile.plan([a, b], [editedA, editedB], latest)).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Field({ cellId: a.id, field: "code" }),
    });
  }),
);

it.effect(
  "identifies the configuration field both clients changed",
  Effect.fn(function* () {
    const local = { ...a, config: { ...a.config, column: 1 } };
    const remote = { ...a, config: { ...a.config, column: 2 } };

    const latest = yield* Document.make(notebookId, [remote]);
    expect(Reconcile.plan([a], [local], latest)).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Field({ cellId: a.id, field: "column" }),
    });
  }),
);

it.effect(
  "recognizes the same change on both sides after normalizing line endings",
  Effect.fn(function* () {
    const editor = { ...a, code: "x = 2\r\nx" };
    const accepted = { ...a, code: "x = 2\nx" };

    const latest = yield* Document.make(notebookId, [accepted]);
    expect(Reconcile.plan([a], [editor], latest)).toEqual({
      _tag: "Ready",
      base: [accepted],
    });
  }),
);

it.effect(
  "combines an editor move with a host edit without replacing the moved cell",
  Effect.fn(function* () {
    const latest = yield* Document.make(notebookId, [editedA, b]);

    const { cells, changes } = applyIncomingAndPlanEdit([a, b], [b, a], latest);

    expect(cells).toEqual([b, editedA]);
    expect(changes).toEqual([
      {
        kind: "set_order",
        order: [b.id, a.id],
        base_etag: latest.record.order_etag,
      },
    ]);
  }),
);

it.effect(
  "keeps host insertions before the next surviving cell during a move and deletion",
  Effect.fn(function* () {
    const x = makeCell("x");
    const y = makeCell("y");
    const z = makeCell("z");
    const base = [a, b, c];
    const editor = [c, a];
    const latest = yield* Document.make(notebookId, [a, x, b, y, c, z]);

    const { cells, changes } = applyIncomingAndPlanEdit(base, editor, latest);

    expect(cells).toEqual([x, y, c, a, z]);
    expect(changes).toEqual([
      { kind: "delete_cell", id: b.id, base_etag: etag(latest, b) },
      {
        kind: "set_order",
        order: [x.id, y.id, c.id, a.id, z.id],
        base_etag: latest.record.order_etag,
      },
    ]);
  }),
);

it.effect(
  "keeps a pasted copy independent when another client edits the original",
  Effect.fn(function* () {
    const copy = { ...a, id: Schemas.CellId.make("copy") };
    const latest = yield* Document.make(notebookId, [editedA]);

    const { cells, changes } = applyIncomingAndPlanEdit([a], [a, copy], latest);

    expect(cells).toEqual([editedA, copy]);
    expect(changes).toEqual([{ kind: "create_cell", cell: copy }]);
  }),
);

it.effect(
  "reports a conflict when one side deletes a cell the other edits",
  Effect.fn(function* () {
    const conflict = {
      _tag: "Conflict",
      reason: Reconcile.Conflict.Presence({ cellId: a.id }),
    };

    const edited = yield* Document.make(notebookId, [editedA]);
    const deleted = yield* Document.make(notebookId);
    expect(Reconcile.plan([a], [], edited)).toEqual(conflict);
    expect(Reconcile.plan([a], [editedA], deleted)).toEqual(conflict);
  }),
);

it.effect.each([
  {
    reason: "incompatible moves",
    base: [a, b, c],
    editor: [b, a, c],
    remote: [a, c, b],
  },
  {
    reason: "a shared insertion at different positions",
    base: [a],
    editor: [a, b],
    remote: [b, a],
  },
  {
    reason: "duplicate editor IDs",
    base: [a],
    editor: [a, editedA],
    remote: [a],
  },
])("reports an order conflict for $reason", ({ base, editor, remote }) =>
  Effect.gen(function* () {
    const latest = yield* Document.make(notebookId, remote);
    expect(Reconcile.plan(base, editor, latest)).toEqual({
      _tag: "Conflict",
      reason: Reconcile.Conflict.Order(),
    });
  }),
);
