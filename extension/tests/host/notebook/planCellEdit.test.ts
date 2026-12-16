import { describe, expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";

import { planCellEdit } from "../../../src/host/notebook/planCellEdit.ts";
import { cell, host } from "../../lib/Revision.ts";

describe("planCellEdit", () => {
  it("replaces the starting cell even when the source matches", () => {
    const blank = cell("blank", "");
    const id = Schemas.CellId.make("editor");
    expect(
      planCellEdit(host(blank), [{ id, code: "" }], new Set([blank.id])),
    ).toMatchObject([
      { kind: "create_cell", cell: { id } },
      { kind: "delete_cell", id: blank.id },
    ]);
  });

  it("keeps an undeclared runtime insertion when the editor reorders cells", () => {
    const [a, runtime, b] = ["a", "runtime", "b"].map((id) => cell(id, id));
    const revision = host(a, runtime, b);
    expect(planCellEdit(revision, [b, a], new Set([a.id, b.id]))).toEqual([
      {
        kind: "set_order",
        order: [runtime.id, b.id, a.id],
        base_etag: revision.document.order_etag,
      },
    ]);
  });
});
