/**
 * Translates language server edits as a unit so VS Code never applies a partial fix.
 * @module
 */
import { Option } from "effect";
import type * as Lsp from "vscode-languageserver-protocol";

import type * as Languages from "../../platform/Languages.ts";
import type * as Documents from "./Documents.ts";

/** Maps edits for the cell that requested formatting, completions, or inlay hints. */
export function fromTextEdits(
  sourceMap: Documents.SourceMap,
  uri: string,
  edits: readonly Lsp.TextEdit[],
) {
  return edits.map(({ range, newText }) => ({
    range: sourceMap.toEditorRange(uri, range),
    newText: sourceMap.toEditorText(newText),
  }));
}

/**
 * Collects the text edits for a rename or code action across cells and files.
 *
 * Pass `newName` for renames. The user's replacement can contain a tag
 * that was absent when the notebook was synchronized.
 *
 * Returns `undefined` for the entire change if any location is unknown or
 * if it requires an unsupported operation such as creating a file.
 */
export function fromWorkspaceEdit(
  sourceMap: Documents.SourceMap,
  edit: Lsp.WorkspaceEdit,
  newName?: string,
) {
  const result: Languages.DocumentEdit[] = [];
  const changes = Object.entries(edit.changes ?? {}).map(([uri, edits]) => ({
    textDocument: { uri },
    edits,
  }));
  for (const change of [...changes, ...(edit.documentChanges ?? [])]) {
    if (!("textDocument" in change)) return undefined;
    for (const edit of change.edits) {
      if (!("newText" in edit)) return undefined;
      const location = sourceMap.toEditor(change.textDocument.uri, edit.range);
      if (Option.isNone(location)) return undefined;
      // Even edits to external files can mention cell-local names.
      result.push({
        ...location.value,
        newText:
          edit.newText === newName
            ? newName
            : sourceMap.toEditorText(edit.newText),
      });
    }
  }
  return result;
}
