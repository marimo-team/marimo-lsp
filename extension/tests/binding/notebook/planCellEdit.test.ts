import { describe, expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Layer, Schema } from "effect";
import { IdGenerator } from "effect/ai/IdGenerator";

import {
  matchCells,
  planCellEdit,
} from "../../../src/binding/notebook/planCellEdit.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

describe("planCellEdit", () => {
  const test = EffectTest.make(
    Layer.sync(IdGenerator, () => {
      let counter = 0;
      return { generateId: () => Effect.sync(() => `new-${++counter}`) };
    }),
  );

  const a = Schemas.CellId.make("a");
  const tag = Schemas.Etag.make("etag");
  const config = {
    column: null,
    disabled: false,
    hide_code: false,
    expand_output: false,
  };
  function local(code: string, cellId?: typeof Schemas.CellId.Type) {
    return { id: cellId, code };
  }
  function cell(key: string, code: string) {
    return { id: Schemas.CellId.make(key), code, name: "_", config, etag: tag };
  }

  test.effect(
    "leaves matching sources and default metadata alone on first sync",
    Effect.fn(function* () {
      expect(
        yield* planCellEdit([cell("a", "42")], [local("42")], tag),
      ).toEqual({
        order: ["a"],
        changes: [],
      });
    }),
  );

  test.effect(
    "reserves known identities before matching edited and moved cells on reload",
    Effect.fn(function* () {
      const result = yield* planCellEdit(
        [cell("a", "x = 1"), cell("b", "x = 2"), cell("c", "x = 2")],
        [local("x = 2"), local("x = 2", a), local("x = 3")],
        tag,
      );
      expect(result.order).toEqual(["b", "a", "c"]);
      expect(result.changes).toEqual([
        {
          kind: "replace_cell",
          cell: expect.objectContaining({ id: "a" }),
          base_etag: tag,
        },
        {
          kind: "replace_cell",
          cell: expect.objectContaining({ id: "c" }),
          base_etag: tag,
        },
        { kind: "set_order", order: result.order, base_etag: tag },
      ]);
    }),
  );

  test.effect(
    "preserves setup identity, appends new cells and deletes missing cells",
    Effect.fn(function* () {
      const previous = [cell("setup", "import os"), cell("a", "1")];
      expect(
        yield* planCellEdit(
          previous,
          [local("1"), local("import os"), local("2")],
          tag,
        ),
      ).toMatchObject({
        order: ["a", "new-1", "new-2"],
        changes: [
          { kind: "create_cell", cell: { id: "new-1" } },
          { kind: "create_cell", cell: { id: "new-2" } },
          { kind: "delete_cell", id: "setup", base_etag: tag },
        ],
      });
    }),
  );

  test.effect(
    "includes metadata edits and places inserted cells in document order",
    Effect.fn(function* () {
      const result = yield* planCellEdit(
        [cell("a", "1")],
        [
          local("2"),
          { ...local("1", a), name: "named", config: { hide_code: true } },
        ],
        tag,
      );
      expect(result.changes).toMatchObject([
        { kind: "create_cell", cell: { id: "new-1" } },
        {
          kind: "replace_cell",
          cell: { id: "a", name: "named", config: { hide_code: true } },
        },
        { kind: "set_order", order: ["new-1", "a"] },
      ]);
    }),
  );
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
