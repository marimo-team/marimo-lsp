import { expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";

import { syncCells } from "../../src/host/syncCells.ts";

const id = (value: string) => Schemas.CellId.make(value);
const tag = Schemas.Etag.make("etag");
const fresh = () => id("new");
const config = {
  column: null,
  disabled: false,
  hide_code: false,
  expand_output: false,
};
function cell(key: string, code: string) {
  return { id: id(key), code, name: "_", config, etag: tag };
}

it("leaves matching sources and default metadata alone on first sync", () => {
  expect(syncCells([cell("a", "42")], [{ code: "42" }], tag, fresh)).toEqual({
    order: ["a"],
    changes: [],
  });
});

it("reserves known identities before matching edited and moved cells on reload", () => {
  const result = syncCells(
    [cell("a", "x = 1"), cell("b", "x = 2"), cell("c", "x = 2")],
    [{ code: "x = 2" }, { id: id("a"), code: "x = 2" }, { code: "x = 3" }],
    tag,
    fresh,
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
});

it("preserves setup identity, appends new cells and deletes missing cells", () => {
  const previous = [cell("setup", "import os"), cell("a", "1")];
  expect(
    syncCells(previous, [{ code: "1" }, { code: "import os" }], tag, fresh),
  ).toMatchObject({
    order: ["a", "new"],
    changes: [
      { kind: "create_cell", cell: { id: "new" } },
      { kind: "delete_cell", id: "setup", base_etag: tag },
    ],
  });
});

it("includes metadata edits and places inserted cells in document order", () => {
  const result = syncCells(
    [cell("a", "1")],
    [
      { code: "2" },
      { id: id("a"), code: "1", name: "named", config: { hide_code: true } },
    ],
    tag,
    fresh,
  );
  expect(result.changes).toMatchObject([
    { kind: "create_cell", cell: { id: "new" } },
    {
      kind: "replace_cell",
      cell: { id: "a", name: "named", config: { hide_code: true } },
    },
    { kind: "set_order", order: ["new", "a"] },
  ]);
});
