import { expect, it } from "@effect/vitest";
import { CellId } from "@marimo-team/host-protocol/Schemas";

import type * as Analysis from "../../../src/binding/notebook/Analysis.ts";
import * as Projection from "../../../src/binding/notebook/Projection.ts";
import { LanguageId, NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as Fake from "../../fake/VsCode.ts";

function snapshot(
  ...rows: [code: string, ...parents: number[]][]
): Analysis.Snapshot {
  const doc = new Fake.NotebookDocument(
    NOTEBOOK_TYPE,
    Fake.Uri.file("/notebook.py"),
    new Fake.NotebookData(
      rows.map(
        ([code]) => new Fake.NotebookCellData(2, code, LanguageId.Python),
      ),
    ),
  );

  const cells = doc.getCells().map((cell, index) => ({
    id: CellId.make(String(index)),
    cell,
    code: cell.document.getText(),
    metadata: cell.metadata,
    version: cell.document.version,
  }));

  const analysis = Object.fromEntries(
    rows.map(([, ...parents], index) => [
      cells[index].id,
      {
        defs: [],
        refs: [],
        local_name_ranges: [],
        parents: parents.map((i) => cells[i].id),
        diagnostics: [],
      },
    ]),
  );

  return { cells, analysis };
}

it("moves shared dependencies before their first use and keeps the original snapshots", () => {
  const input = snapshot(
    ["a + b", 3, 2],
    ["unfinished ="],
    ["_tmp = x\na = _tmp", 4],
    ["_tmp = x + 1\nb = _tmp", 4],
    ["x = 10"],
  );
  const original = [...input.cells];
  const projected = Projection.fromSnapshot(input);

  expect(projected).toHaveLength(original.length);
  for (const [index, source] of [4, 2, 3, 0, 1].entries()) {
    expect(projected[index]).toBe(original[source]);
    expect(input.cells[index]).toBe(original[index]);
  }
});

it("keeps a cycle without losing its dependencies or blocking unrelated cells", () => {
  const input = snapshot(
    ["a", 1],
    ["a = b", 2],
    ["b = a + x", 1, 3],
    ["x = 1"],
    ["y", 5],
    ["y = 2"],
  );

  expect(Projection.fromSnapshot(input).map((cell) => cell.code)).toEqual([
    "x = 1",
    "b = a + x",
    "a = b",
    "a",
    "y = 2",
    "y",
  ]);
});
