import { describe, expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";

import { planCellEdit } from "../../../src/host/notebook/planCellEdit.ts";
import { makeRevision } from "../../lib/makeRevision.ts";

const blank = {
  id: Schemas.CellId.make("blank"),
  code: "",
  name: "_",
  config: {
    column: null,
    disabled: false,
    hide_code: false,
    expand_output: false,
  },
};

describe("planCellEdit", () => {
  it("replaces the starting cell even when the source matches", () => {
    const id = Schemas.CellId.make("editor");
    const revision = makeRevision(blank);

    expect(
      planCellEdit(revision, [{ id, code: "" }], new Set([blank.id])),
    ).toMatchObject([
      { kind: "create_cell", cell: { id } },
      { kind: "delete_cell", id: blank.id },
    ]);
  });

  it("keeps an undeclared runtime insertion when the editor reorders cells", () => {
    const a = { ...blank, id: Schemas.CellId.make("a"), code: "a" };
    const runtime = { ...blank, id: Schemas.CellId.make("runtime"), code: "x" };
    const b = { ...blank, id: Schemas.CellId.make("b"), code: "b" };
    const revision = makeRevision(a, runtime, b);

    expect(planCellEdit(revision, [b, a], new Set([a.id, b.id]))).toEqual([
      {
        kind: "set_order",
        order: [runtime.id, b.id, a.id],
        base_etag: revision.document.order_etag,
      },
    ]);
  });
});
