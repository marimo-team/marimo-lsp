/**
 * Keeps cell-local names distinct when a type checker reads a notebook as one Python file.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import type * as vscode from "vscode";

import { LanguageId } from "../../constants.ts";
import type * as Analysis from "../../notebook/Analysis.ts";

/** A Python source position before or after rewriting local names. */
type Position = typeof Schemas.Position.Type;
/** The span of a name or diagnostic in Python source. */
type Range = typeof Schemas.Range.Type;

/** Python source and the cell ID used to keep local names distinct. */
interface CellSource {
  readonly id: typeof Schemas.CellId.Type;
  readonly code: string;
}

/**
 * Maps positions between the original cell and the Python text sent to the server.
 *
 * Lines and UTF-16 columns start at zero. Both sides measure positions
 * from the start of this cell. If you combine cells into one document,
 * account for each cell's starting line separately.
 */
export interface ProjectedCell {
  /** The cell's tag, such as `mo_ab`, or `undefined` for unchanged source. */
  readonly tag: string | undefined;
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
 * Use `fromSnapshot` when several cells share one type checker session.
 *
 * @example
 * const source = PythonSource.fromCell(cell, analysis[cell.id].local_name_ranges)
 * const cursor = source.toServerPosition(editorPosition)
 */
export function fromCell(
  cell: CellSource,
  localNameRanges: readonly Range[],
): ProjectedCell {
  return projectCell(cell, localNameRanges, tagPrefix(cell.code));
}

/**
 * Projects the Python cells with local names in one notebook revision.
 *
 * A diagnostic can quote a name from any cell. Choose tags that appear
 * nowhere in the notebook, including after Python normalizes identifiers.
 * Only the collision check sees the normalized text.
 */
export function fromSnapshot({ cells, analysis }: Analysis.Snapshot) {
  const prefix = tagPrefix(cells.map((cell) => cell.code).join("\n"));
  const sources = new Map<vscode.TextDocument, ProjectedCell>();
  const tags = [];
  for (const input of cells) {
    const ranges = analysis[input.id].local_name_ranges;
    const document = input.cell.document;
    if (document.languageId !== LanguageId.Python || !ranges.length) continue;
    const source = projectCell(input, ranges, prefix);
    sources.set(document, source);
    if (source.tag) tags.push(source.tag);
  }
  return { sources, signature: tags.sort().join(",") };
}

// Choose a prefix once per revision so each cell can build its tag
// without searching the whole notebook again.
function tagPrefix(code: string) {
  const normalized = code.normalize("NFKC");
  let prefix = "mo_";
  while (normalized.includes(prefix)) prefix = "m" + prefix;
  return prefix;
}

function projectCell(
  { id, code }: CellSource,
  localNameRanges: readonly Range[],
  prefix: string,
): ProjectedCell {
  const rangesByLine = Map.groupBy(localNameRanges, ({ start }) => start.line);
  let text = code;
  let tag: string | undefined;
  let addedWidth = 0;
  if (rangesByLine.size > 0) {
    // Escape underscores too so IDs like "a-b" and "a_45_b" stay distinct.
    tag =
      prefix +
      id.replaceAll(/[^a-zA-Z0-9]/gu, (char) => `_${char.codePointAt(0)}_`);
    const suffix = "__" + tag;
    addedWidth = suffix.length;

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
          name === "_" || name === "__" ? `_${tag}_${name}` : name + suffix;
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
      serverColumn += addedWidth;
    }
    return { line, character: serverColumn };
  }

  function toEditorPosition({ line, character }: Position): Position {
    let editorColumn = character;
    for (const { end } of rangesByLine.get(line) ?? []) {
      if (editorColumn <= end.character) break;
      editorColumn = Math.max(end.character, editorColumn - addedWidth);
    }
    return { line, character: editorColumn };
  }

  return {
    tag,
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

/**
 * Builds a translator for the names in one notebook revision.
 *
 * Map each cell's tag to its server URI. A tag can appear at either end
 * of a name. For example, `_df__mo_ab` and `_mo_ab__` translate back to
 * `_df` and `_` in the editor.
 */
export function makeNameMap(uriByTag: ReadonlyMap<string, string>) {
  const uriByMarker = new Map<string, string>();
  for (const [tag, uri] of uriByTag) {
    uriByMarker.set(`__${tag}`, uri);
    uriByMarker.set(`_${tag}_`, uri);
  }
  // Match the longest marker first when one cell ID starts with another.
  // Tags contain only ASCII letters, digits and underscores.
  const alternatives = [...uriByMarker.keys()].sort(
    (a, b) => b.length - a.length,
  );
  const pattern = alternatives.length
    ? new RegExp(alternatives.join("|"), "g")
    : undefined;
  return {
    /** Removes this notebook's markers from any text the server returns. */
    toEditorText(text: string) {
      return pattern ? text.replace(pattern, "") : text;
    },
    /** Checks the original label before translation removes the owning cell's tag. */
    isCompletionVisible(uri: string, label: string) {
      const marker = pattern && label.match(pattern)?.[0];
      return !marker || uriByMarker.get(marker) === uri;
    },
  };
}
