/**
 * Represents a complete notebook revision observed by a client.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { HashMap, Option } from "effect";

type CellId = typeof Schemas.CellId.Type;

/**
 * The document and its cells at one host version.
 *
 * Read cells in `document.order`. An unchanged cell can have an earlier
 * version than the document, and its source can be hidden from the client.
 */
export interface Revision {
  readonly document: typeof Schemas.Document.Type;
  readonly cells: HashMap.HashMap<CellId, typeof Schemas.Cell.Type>;
}

/**
 * Reads the editable fields of a cell if the host supplied its source.
 *
 * An empty string is valid source. A missing record or hidden source
 * leaves the client without enough information to compare the cell.
 */
export function readCell(revision: Revision, id: CellId) {
  const cell = Option.getOrUndefined(HashMap.get(revision.cells, id));
  if (!cell || cell.id !== id || cell.code === null) return undefined;

  const { code, name, config } = cell;
  return { id, code, name, config };
}
