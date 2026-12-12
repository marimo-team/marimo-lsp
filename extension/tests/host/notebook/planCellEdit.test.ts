import { describe, expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";

import { planCellEdit } from "../../../src/host/notebook/planCellEdit.ts";

describe("planCellEdit", () => {
  const tag = Schemas.Etag.make("etag");
  const config = {
    column: null,
    disabled: false,
    hide_code: false,
    expand_output: false,
  };
  function cell(key: string, code: string) {
    return { id: Schemas.CellId.make(key), code, name: "_", config, etag: tag };
  }

  it("replaces the starting cell even when the source matches", () => {
    const blank = cell("blank", "");
    const id = Schemas.CellId.make("editor");
    expect(
      planCellEdit([blank], [{ id, code: "" }], tag, new Set([blank.id])),
    ).toMatchObject([
      { kind: "create_cell", cell: { id } },
      { kind: "delete_cell", id: blank.id },
    ]);
  });

  it("keeps an undeclared runtime insertion when the editor reorders cells", () => {
    const [a, runtime, b] = ["a", "runtime", "b"].map((id) => cell(id, id));
    expect(
      planCellEdit([a, runtime, b], [b, a], tag, new Set([a.id, b.id])),
    ).toEqual([
      { kind: "set_order", order: [runtime.id, b.id, a.id], base_etag: tag },
    ]);
  });
});
