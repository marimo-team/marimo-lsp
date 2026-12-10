import { describe, expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Schema } from "effect";

import {
  matchCells,
  planCellEdit,
} from "../../../src/binding/notebook/planCellEdit.ts";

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
      planCellEdit(
        [blank],
        [{ id, code: "" }],
        tag,
        new Map([[blank.id, { cell: blank, etag: tag }]]),
      ),
    ).toMatchObject([
      { kind: "create_cell", cell: { id } },
      { kind: "delete_cell", id: blank.id },
    ]);
  });

  it("keeps an undeclared runtime insertion when the editor reorders cells", () => {
    const [a, runtime, b] = ["a", "runtime", "b"].map((id) => cell(id, id));
    expect(
      planCellEdit(
        [a, runtime, b],
        [b, a],
        tag,
        new Map([
          [a.id, { cell: a, etag: tag }],
          [b.id, { cell: b, etag: tag }],
        ]),
      ),
    ).toEqual([
      { kind: "set_order", order: [runtime.id, b.id, a.id], base_etag: tag },
    ]);
  });
});

describe("matchCells", () => {
  it("assigns edited and reordered cells by source similarity", () => {
    // "b" is closer to "bc", but "bcd" needs that match more.
    expect(matchCells(["bc", "a"], ["b", "bcd"])).toEqual([1, 0]);
    // A matching prefix and suffix must not count the same character twice.
    expect(matchCells(["a", "ab"], ["aba"])).toEqual([1]);
  });

  it("uses the nearest available duplicate and leaves surplus cells unmatched", () => {
    expect(matchCells(["same", "same", "x"], ["x", "other", "same"])).toEqual([
      2, 0, 1,
    ]);
    expect(
      matchCells(["abc", "def", "ghi"], ["ghij", "abcd", "defg", "ghij"]),
    ).toEqual([undefined, 0, 1, 2]);
  });

  it("keeps edited cells beside insertions and deletions", () => {
    expect(
      matchCells(["x = 1", "y = 2"], ["x = 10", "z = 5", "y = 20"]),
    ).toEqual([0, undefined, 1]);
    expect(matchCells(["y = x + 1", "x = 1"], ["y = 2 + 1"])).toEqual([0]);
  });

  const sources = Schema.Array(Schema.Literals(["", "a", "ab", "abc", "b"]));
  it.prop(
    "matches as many cells as possible without reusing a previous cell",
    { previous: sources, incoming: sources },
    ({ previous, incoming }) => {
      const result = matchCells(previous, incoming);
      const matched = result.filter((index) => index !== undefined);
      expect(result).toHaveLength(incoming.length);
      expect(new Set(matched).size).toBe(matched.length);
      expect(matched).toHaveLength(Math.min(previous.length, incoming.length));
      for (const index of matched) {
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThan(previous.length);
      }
    },
    { arbitrary: { runs: 300, seed: 7 } },
  );
});
