/**
 * Keeps cell-local names distinct when a type checker reads a notebook as one Python file.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";

type Position = typeof Schemas.Position.Type;
type Range = typeof Schemas.Range.Type;
type Cell = Pick<typeof Schemas.CellInput.Type, "id" | "code">;

/**
 * Maps positions between the original cell and the Python text sent to the server.
 *
 * Lines and UTF-16 columns start at zero. Both sides measure positions
 * from the start of this cell. If you combine cells into one document,
 * account for each cell's starting line separately.
 */
export interface ProjectedCell {
  /** The cell's source with a distinct spelling for each cell-local name. */
  readonly text: string;
  /** Maps an editor position to the server, keeping a cursor after a name at its new end. */
  readonly toServerPosition: (position: Position) => Position;
  /** Maps a server position back to the editor, collapsing added text to the name's end. */
  readonly toEditorPosition: (position: Position) => Position;
  /** Maps an editor selection to the corresponding range in the rewritten text. */
  readonly toServerRange: (range: Range) => Range;
  /** Maps a server range, such as a diagnostic, back to the original cell. */
  readonly toEditorRange: (range: Range) => Range;
}

/**
 * Rewrites the cell-local names that marimo identified in this revision.
 *
 * Pass the ranges in source order from the same revision as the cell.
 * Keep the result until the server responds so you can map its ranges
 * back to the text the user was editing.
 *
 * @example
 * const source = PythonSource.fromCell(cell, analysis[cell.id].local_name_ranges)
 * const cursor = source.toServerPosition(editorPosition)
 */
export function fromCell(
  { id, code }: Cell,
  localNameRanges: readonly Range[],
): ProjectedCell {
  const rangesByLine = Map.groupBy(localNameRanges, ({ start }) => start.line);
  let text = code;
  let suffix = "";
  if (rangesByLine.size > 0) {
    // Escape underscores too so IDs like "a-b" and "a_45_b" stay distinct.
    let cellTag =
      "mo_" +
      id.replaceAll(/[^a-zA-Z0-9]/gu, (char) => `_${char.codePointAt(0)}_`);
    // Python normalizes identifiers before comparing them. Avoid a tag
    // that could make a cell variable collide with a function parameter.
    const normalizedCode = code.normalize("NFKC");
    while (normalizedCode.includes(cellTag)) cellTag = "m" + cellTag;
    suffix = "__" + cellTag;

    // The split keeps each line ending immediately after its line.
    const parts = code.split(/(\r\n?|\n)/);
    for (const [line, ranges] of rangesByLine) {
      const original = parts[2 * line];
      let rewritten = "";
      let copyFrom = 0;
      for (const { start, end } of ranges) {
        const name = original.slice(start.character, end.character);
        rewritten += original.slice(copyFrom, start.character);
        // Names starting with two underscores can be public in marimo.
        // Keep one leading underscore and add the same width for every name.
        rewritten +=
          name === "_" || name === "__" ? `_${cellTag}_${name}` : name + suffix;
        copyFrom = end.character;
      }
      parts[2 * line] = rewritten + original.slice(copyFrom);
    }
    text = parts.join("");
  }

  function toServerPosition({ line, character }: Position): Position {
    let serverColumn = character;
    for (const { end } of rangesByLine.get(line) ?? []) {
      if (character < end.character) break;
      serverColumn += suffix.length;
    }
    return { line, character: serverColumn };
  }

  function toEditorPosition({ line, character }: Position): Position {
    let editorColumn = character;
    for (const { end } of rangesByLine.get(line) ?? []) {
      if (editorColumn <= end.character) break;
      editorColumn = Math.max(end.character, editorColumn - suffix.length);
    }
    return { line, character: editorColumn };
  }

  return {
    text,
    toServerPosition,
    toEditorPosition,
    toServerRange: ({ start, end }) => ({
      start: toServerPosition(start),
      end: toServerPosition(end),
    }),
    toEditorRange: ({ start, end }) => ({
      start: toEditorPosition(start),
      end: toEditorPosition(end),
    }),
  };
}
