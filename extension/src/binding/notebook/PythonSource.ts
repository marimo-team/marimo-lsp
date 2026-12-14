/**
 * Gives cell-local Python names distinct spellings in a type checker's view of a notebook.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";

type Position = typeof Schemas.Position.Type;
type Range = typeof Schemas.Range.Type;
type Cell = Pick<typeof Schemas.CellInput.Type, "id" | "code">;

/** Projects a cell using the source-ordered private name ranges from the same revision. */
export function make(
  { id, code }: Cell,
  analysis: { readonly private_names: readonly Range[] },
) {
  const byLine = Map.groupBy(analysis.private_names, ({ end }) => end.line);
  let text = code;
  let suffix = "";
  if (byLine.size > 0) {
    // Escape underscores too so IDs like "a-b" and "a_45_b" stay distinct.
    let tag =
      "mo_" + id.replaceAll(/[^a-zA-Z0-9]/gu, (c) => `_${c.codePointAt(0)}_`);
    // Avoid capturing references with an existing local or parameter.
    const normalized = code.normalize("NFKC");
    while (normalized.includes(tag)) tag = "m" + tag;
    suffix = "__" + tag;

    // Capturing the separators preserves mixed line endings and trailing newlines.
    const parts = code.split(/(\r\n?|\n)/);
    for (const [line, names] of byLine) {
      const original = parts[2 * line];
      let rewritten = "";
      let from = 0;
      for (const { start, end } of names) {
        const name = original.slice(start.character, end.character);
        rewritten += original.slice(from, start.character);
        // Keep exactly one leading underscore even for _ and __. Both
        // spellings grow by suffix.length, so the same position map applies.
        rewritten +=
          name === "_" || name === "__" ? `_${tag}_${name}` : name + suffix;
        from = end.character;
      }
      parts[2 * line] = rewritten + original.slice(from);
    }
    text = parts.join("");
  }

  /** A cursor just after a name stays after the entire generated name. */
  function toServer({ line, character }: Position): Position {
    let column = character;
    for (const { end } of byLine.get(line) ?? []) {
      if (character < end.character) break;
      column += suffix.length;
    }
    return { line, character: column };
  }

  /** Collapse the inserted suffix to the end of the original identifier. */
  function toEditor({ line, character }: Position): Position {
    let column = character;
    for (const { end } of byLine.get(line) ?? []) {
      if (column <= end.character) break;
      column = Math.max(end.character, column - suffix.length);
    }
    return { line, character: column };
  }

  return {
    text,
    toServer,
    toEditor,
    toServerRange: ({ start, end }: Range): Range => ({
      start: toServer(start),
      end: toServer(end),
    }),
    toEditorRange: ({ start, end }: Range): Range => ({
      start: toEditor(start),
      end: toEditor(end),
    }),
  };
}
