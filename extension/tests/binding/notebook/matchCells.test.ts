import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { matchCells } from "../../../src/binding/notebook/matchCells.ts";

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
