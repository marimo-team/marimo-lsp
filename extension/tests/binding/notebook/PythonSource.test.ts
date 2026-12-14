import { expect, it } from "@effect/vitest";
import { CellId } from "@marimo-team/host-protocol/Schemas";

import * as PythonSource from "../../../src/binding/notebook/PythonSource.ts";

const position = (line: number, character: number) => ({ line, character });
const range = (line: number, start: number, end: number) => ({
  start: position(line, start),
  end: position(line, end),
});
const id = CellId.make("abcd");

it("only rewrites the occurrences selected by marimo", () => {
  const code = '_x = "_x"\nvalue = obj._x + _x  # _x';
  expect(PythonSource.make({ id, code }, { private_names: [] }).text).toBe(
    code,
  );
  const source = PythonSource.make(
    { id, code },
    { private_names: [range(0, 0, 2), range(1, 17, 19)] },
  );
  expect(source.text).toBe(
    '_x__mo_abcd = "_x"\nvalue = obj._x + _x__mo_abcd  # _x',
  );
});

it("keeps _ and __ private and distinct from public names", () => {
  const code = "_, __ = 1, 2\n___mo_abcd = _ + __";
  const source = PythonSource.make(
    { id, code },
    {
      private_names: [
        range(0, 0, 1),
        range(0, 3, 5),
        range(1, 13, 14),
        range(1, 17, 19),
      ],
    },
  );
  expect(source.text).toBe(
    "_mmo_abcd__, _mmo_abcd___ = 1, 2\n___mo_abcd = _mmo_abcd__ + _mmo_abcd___",
  );
  expect(source.toServerRange(range(0, 3, 5))).toEqual(range(0, 13, 25));
});

it("avoids capturing a reference with an existing function parameter", () => {
  const code = "_x = 1\ndef f(_x__mo_abcd): return _x";
  const source = PythonSource.make(
    { id, code },
    { private_names: [range(0, 0, 2), range(1, 27, 29)] },
  );
  expect(source.text).toBe(
    "_x__mmo_abcd = 1\ndef f(_x__mo_abcd): return _x__mmo_abcd",
  );
});

it("keeps arbitrary cell IDs distinct and safe for Python identifiers", () => {
  const names = ["a-b", "a_45_b", "a_b", "ab", "🍊", "a/b"].map(
    (key) =>
      PythonSource.make(
        { id: CellId.make(key), code: "_x" },
        { private_names: [range(0, 0, 2)] },
      ).text,
  );
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(/^_x__mo_[A-Za-z0-9_]+$/);
});

it("maps completion positions before and after the dot in incomplete Python", () => {
  const source = PythonSource.make(
    { id, code: "_df." },
    { private_names: [range(0, 0, 3)] },
  );
  expect(source.text).toBe("_df__mo_abcd.");
  const dot = source.text.indexOf(".");
  expect(source.toServer(position(0, 2))).toEqual(position(0, 2));
  expect(source.toServer(position(0, 3))).toEqual(position(0, dot));
  expect(source.toServer(position(0, 4))).toEqual(position(0, dot + 1));
  for (let column = 3; column <= dot; column++) {
    expect(source.toEditor(position(0, column))).toEqual(position(0, 3));
  }
});

it("maps rename edits and diagnostics spanning several insertions", () => {
  const names = [range(0, 0, 2), range(0, 5, 7), range(0, 10, 12)];
  const source = PythonSource.make(
    { id, code: "_x = _y + _x" },
    { private_names: names },
  );
  expect(source.text).toBe("_x__mo_abcd = _y__mo_abcd + _x__mo_abcd");
  const serverNames = [range(0, 0, 11), range(0, 14, 25), range(0, 28, 39)];
  expect(names.map(source.toServerRange)).toEqual(serverNames);
  expect(serverNames.map(source.toEditorRange)).toEqual(names);
  expect(source.toEditorRange(range(0, 14, 39))).toEqual(range(0, 5, 12));
  expect(source.toEditorRange(range(0, 16, 22))).toEqual(range(0, 7, 7));
});

it("round trips every UTF-16 position without changing line endings", () => {
  const code = "s = '🍊'; _π = _π + 1\r\n\nx = _π\r";
  const source = PythonSource.make(
    { id, code },
    { private_names: [range(0, 10, 12), range(0, 15, 17), range(2, 4, 6)] },
  );
  expect(source.text).toBe(
    "s = '🍊'; _π__mo_abcd = _π__mo_abcd + 1\r\n\nx = _π__mo_abcd\r",
  );
  const span = { start: position(0, 15), end: position(2, 6) };
  expect(source.toServerRange(span)).toEqual({
    start: position(0, 24),
    end: position(2, 15),
  });
  for (const [line, text] of code.split(/\r\n?|\n/).entries()) {
    for (let column = 0; column <= text.length; column++) {
      const cursor = position(line, column);
      expect(source.toEditor(source.toServer(cursor))).toEqual(cursor);
    }
  }
});
