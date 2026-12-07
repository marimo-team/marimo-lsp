import * as NodeUtil from "node:util";

import * as Vitest from "@effect/vitest";

import type { CellView } from "../../src/binding/NotebookState.ts";
import { ERROR, STDERR, STDOUT, outputsOf } from "../../src/binding/Outputs.ts";
import {
  completed,
  consoleMedia,
  execution,
  failure,
  output,
  text,
} from "./fixtures.ts";

const decoder = new TextDecoder();

const shown = (view: CellView, indexOf?: (id: string) => number | undefined) =>
  outputsOf(view, indexOf).map(({ items }) =>
    items.map(({ mime, data }) => [mime, decoder.decode(data)]),
  );

Vitest.describe("outputsOf", () => {
  Vitest.it("orders console text, console media, output, then error", () => {
    const view: CellView = {
      execution: execution("e1", "a", failure({ name: "ValueError" })),
      output: output("e1", { mimetype: "text/plain", data: "42" }),
      console: [
        text("c1", "e1", 0, "stdout", "a"),
        consoleMedia("c2", "e1", 1, {
          mimetype: "text/html",
          data: "<b>m</b>",
        }),
        text("c3", "e1", 2, "stderr", "w"),
        text("c4", "e1", 3, "stdout", "b"),
      ],
    };
    Vitest.expect(shown(view)).toEqual([
      [[STDOUT, "ab"]],
      [[STDERR, "w"]],
      [["text/html", "<b>m</b>"]],
      [["text/plain", "42"]],
      [[ERROR, JSON.stringify({ name: "ValueError", message: "boom" })]],
    ]);
    Vitest.expect(outputsOf(view).map((output) => output.slot)).toEqual([
      "stdout",
      "stderr",
      "console:c2",
      "main",
      "error",
    ]);
  });

  Vitest.it("expands a mimebundle into one output", () => {
    const view: CellView = {
      execution: execution("e1", "a", completed()),
      output: output("e1", {
        mimetype: "application/vnd.marimo+mimebundle",
        data: JSON.stringify({
          "text/plain": "x",
          "application/json": { a: 1 },
        }),
      }),
      console: [],
    };
    Vitest.expect(shown(view)).toEqual([
      [
        ["text/plain", "x"],
        ["application/json", '{"a":1}'],
      ],
    ]);
  });

  Vitest.it("decodes binary media from base64 and data URLs", () => {
    const view = (data: string): CellView => ({
      execution: execution("e1", "a", completed()),
      output: output("e1", { mimetype: "image/png", data }),
      console: [],
    });
    const bytes = (v: CellView) => Array.from(outputsOf(v)[0].items[0].data);
    Vitest.expect(bytes(view("AQID"))).toEqual([1, 2, 3]);
    Vitest.expect(bytes(view("data:image/png;base64,AQID"))).toEqual([1, 2, 3]);
  });

  Vitest.it("shows a traceback with its cell frames numbered", () => {
    const view: CellView = {
      execution: execution(
        "e1",
        "a",
        failure({
          traceback: {
            mimetype: "text/html",
            data: '<pre>  File "/tmp/__marimo__cell_Hbol_.py", line 2\nValueError: a &lt; b</pre>',
          },
        }),
      ),
      output: output("e1", {
        mimetype: "application/vnd.marimo+error",
        data: "[]",
      }),
      console: [],
    };
    const [[[mime, data]]] = shown(view, (id) =>
      id === "Hbol" ? 2 : undefined,
    );
    Vitest.expect(mime).toBe(ERROR);
    const { stack } = JSON.parse(data);
    Vitest.expect(NodeUtil.stripVTControlCharacters(stack)).toBe(
      "  Cell cell-3, line 2\nValueError: a < b",
    );
  });
});
