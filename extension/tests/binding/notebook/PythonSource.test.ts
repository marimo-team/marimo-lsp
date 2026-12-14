import { expect, it } from "@effect/vitest";
import { CellId } from "@marimo-team/host-protocol/Schemas";

import * as PythonSource from "../../../src/binding/notebook/PythonSource.ts";

const position = (line: number, character: number) => ({ line, character });
const range = (line: number, start: number, end: number) => ({
  start: position(line, start),
  end: position(line, end),
});
const id = CellId.make("abcd");

it("rewrites only the occurrences selected by marimo", () => {
  const code = '_x = "_x"\nvalue = obj._x + _x  # _x';
  expect(PythonSource.fromCell({ id, code }, []).text).toBe(code);
  const source = PythonSource.fromCell({ id, code }, [
    range(0, 0, 2),
    range(1, 17, 19),
  ]);
  expect(source.text).toBe(
    '_x__mo_abcd = "_x"\nvalue = obj._x + _x__mo_abcd  # _x',
  );
});

it("keeps _ and __ distinct from public names", () => {
  const code = "_, __ = 1, 2\n___mo_abcd = _ + __";
  const source = PythonSource.fromCell({ id, code }, [
    range(0, 0, 1),
    range(0, 3, 5),
    range(1, 13, 14),
    range(1, 17, 19),
  ]);
  expect(source.text).toBe(
    "_mmo_abcd__, _mmo_abcd___ = 1, 2\n___mo_abcd = _mmo_abcd__ + _mmo_abcd___",
  );
  expect(source.toServerRange(range(0, 3, 5))).toEqual(range(0, 13, 25));
});

it("keeps a cell variable distinct from a Unicode-equivalent parameter", () => {
  const code = "_x = 1\ndef f(_x__ｍｏ_abcd): return _x";
  const source = PythonSource.fromCell({ id, code }, [
    range(0, 0, 2),
    range(1, 27, 29),
  ]);
  expect(source.text).toBe(
    "_x__mmo_abcd = 1\ndef f(_x__ｍｏ_abcd): return _x__mmo_abcd",
  );
});

it("turns distinct cell IDs into distinct Python identifiers", () => {
  const names = ["a-b", "a_45_b", "a_b", "ab", "🍊", "a/b"].map(
    (cellId) =>
      PythonSource.fromCell({ id: CellId.make(cellId), code: "_x" }, [
        range(0, 0, 2),
      ]).text,
  );
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(/^_x__mo_[A-Za-z0-9_]+$/);
});

it("maps completion positions on both sides of a trailing dot", () => {
  const source = PythonSource.fromCell({ id, code: "_df." }, [range(0, 0, 3)]);
  expect(source.text).toBe("_df__mo_abcd.");
  const dot = source.text.indexOf(".");
  expect(source.toServerPosition(position(0, 2))).toEqual(position(0, 2));
  expect(source.toServerPosition(position(0, 3))).toEqual(position(0, dot));
  expect(source.toServerPosition(position(0, 4))).toEqual(position(0, dot + 1));
  for (let column = 3; column <= dot; column++) {
    expect(source.toEditorPosition(position(0, column))).toEqual(
      position(0, 3),
    );
  }
});

it("maps rename edits and diagnostics spanning several names", () => {
  const editorRanges = [range(0, 0, 2), range(0, 5, 7), range(0, 10, 12)];
  const source = PythonSource.fromCell(
    { id, code: "_x = _y + _x" },
    editorRanges,
  );
  expect(source.text).toBe("_x__mo_abcd = _y__mo_abcd + _x__mo_abcd");
  const serverRanges = [range(0, 0, 11), range(0, 14, 25), range(0, 28, 39)];
  expect(editorRanges.map(source.toServerRange)).toEqual(serverRanges);
  expect(serverRanges.map(source.toEditorRange)).toEqual(editorRanges);
  expect(source.toEditorRange(range(0, 14, 39))).toEqual(range(0, 5, 12));
  expect(source.toEditorRange(range(0, 16, 22))).toEqual(range(0, 7, 7));
});

it("round trips every UTF-16 position without changing line endings", () => {
  const code = "s = '🍊'; _π = _π + 1\r\n\nx = _π\r";
  const source = PythonSource.fromCell({ id, code }, [
    range(0, 10, 12),
    range(0, 15, 17),
    range(2, 4, 6),
  ]);
  expect(source.text).toBe(
    "s = '🍊'; _π__mo_abcd = _π__mo_abcd + 1\r\n\nx = _π__mo_abcd\r",
  );
  const selection = { start: position(0, 15), end: position(2, 6) };
  expect(source.toServerRange(selection)).toEqual({
    start: position(0, 24),
    end: position(2, 15),
  });
  for (const [line, text] of code.split(/\r\n?|\n/).entries()) {
    for (let column = 0; column <= text.length; column++) {
      const cursor = position(line, column);
      expect(source.toEditorPosition(source.toServerPosition(cursor))).toEqual(
        cursor,
      );
    }
  }
});

it("removes this revision's tags and hides other cells' local names", () => {
  const names = PythonSource.makeNameMap(
    new Map([
      ["mo_ab", "first"],
      ["mo_abcd", "second"],
      ["mmo_xy", "third"],
    ]),
  );
  expect(
    names.toEditorText(
      "def _f__mo_ab(_mo_abcd__, _mo_abcd___) -> _X__mmo_xy: _v__mo_xy",
    ),
  ).toBe("def _f(_, __) -> _X: _v__mo_xy");
  expect(names.isCompletionVisible("first", "_df__mo_ab")).toBe(true);
  expect(names.isCompletionVisible("first", "_df__mo_abcd")).toBe(false);
  expect(names.isCompletionVisible("first", "_mo_abcd___")).toBe(false);
  expect(names.isCompletionVisible("first", "users")).toBe(true);
});
