/**
 * What a cell's latest execution looks like as VS Code outputs.
 *
 * Plain MIME outputs only: console text first, as Jupyter orders it, then
 * console media, then the execution's output, then its error. Each output
 * is a list of alternative representations of one value, in a slot that
 * names what it shows, so a rerun can update the output in that slot.
 *
 * Media carries text, JSON as text, and binary types as base64, possibly as
 * a data URL. A marimo mimebundle is one output with an item per type.
 * Interactive marimo outputs need the renderer, which is not wired to the
 * host yet.
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";

import { type CellIdToIndex, parseTraceback } from "../lib/tracebacks.ts";
import type { CellView } from "./NotebookState.ts";

type Media = typeof Schemas.Media.Type;

export interface Item {
  readonly mime: string;
  readonly data: Uint8Array;
}

export interface Output {
  /** `stdout`, `stderr`, `console:<id>`, `main`, or `error`. */
  readonly slot: string;
  readonly items: ReadonlyArray<Item>;
}

/** The MIME types VS Code renders as a cell's stdout, stderr, and error. */
export const STDOUT = "application/vnd.code.notebook.stdout";
export const STDERR = "application/vnd.code.notebook.stderr";
export const ERROR = "application/vnd.code.notebook.error";

const MIMEBUNDLE = "application/vnd.marimo+mimebundle";
const MARIMO_ERROR = "application/vnd.marimo+error";

const encoder = new TextEncoder();

const isText = (mime: string) =>
  mime.startsWith("text/") ||
  mime === "image/svg+xml" ||
  mime.endsWith("+json") ||
  mime === "application/json" ||
  mime === "application/javascript";

const base64 = (data: string) => {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  return Uint8Array.from(
    atob(comma === -1 ? data : data.slice(comma + 1)),
    (c) => c.charCodeAt(0),
  );
};

const item = (mime: string, data: string): Item | undefined => {
  if (data.length === 0) return undefined;
  if (isText(mime)) return { mime, data: encoder.encode(data) };
  try {
    return { mime, data: base64(data) };
  } catch {
    return undefined;
  }
};

const media = ({ mimetype, data }: Media): ReadonlyArray<Item> => {
  if (mimetype === MARIMO_ERROR) return [];
  if (mimetype === MIMEBUNDLE) {
    let bundle: unknown;
    try {
      bundle = JSON.parse(data);
    } catch {
      return [];
    }
    if (typeof bundle !== "object" || bundle === null) return [];
    return Object.entries(bundle).flatMap(([mime, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const found = item(mime, text);
      return found === undefined ? [] : [found];
    });
  }
  const found = item(mimetype, data);
  return found === undefined ? [] : [found];
};

/**
 * The outputs of one cell's view. `indexOf` names the cells a traceback's
 * frames point into, as VS Code numbers them.
 */
export const outputsOf = (
  view: CellView,
  indexOf?: CellIdToIndex,
): ReadonlyArray<Output> => {
  const outputs: Output[] = [];
  const text = { stdout: "", stderr: "" };
  for (const entry of view.console) {
    if (entry.content.kind === "text") {
      text[entry.content.stream] += entry.content.text;
    }
  }
  const add = (slot: string, items: ReadonlyArray<Item>) => {
    if (items.length > 0) outputs.push({ slot, items });
  };
  for (const stream of ["stdout", "stderr"] as const) {
    if (text[stream]) {
      const mime = stream === "stdout" ? STDOUT : STDERR;
      add(stream, [{ mime, data: encoder.encode(text[stream]) }]);
    }
  }
  for (const entry of view.console) {
    if (entry.content.kind === "media") {
      add(`console:${entry.id}`, media(entry.content.media));
    }
  }
  if (view.output?.media) add("main", media(view.output.media));
  const state = view.execution.state;
  if (state.status === "completed" && state.outcome.kind === "failed") {
    const { error } = state.outcome;
    add("error", [
      {
        mime: ERROR,
        data: encoder.encode(
          JSON.stringify({
            name: error.name ?? error.kind,
            message: error.message,
            stack: error.traceback
              ? parseTraceback(error.traceback.data, indexOf).stack
              : undefined,
          }),
        ),
      },
    ]);
  }
  return outputs;
};
