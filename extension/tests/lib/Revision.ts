import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { HashMap } from "effect";

import type { Cell } from "../../src/binding/notebook/Reconcile.ts";
import type { Revision } from "../../src/host/notebook/planCellEdit.ts";

export function cell(id: string, code = id): Cell {
  return {
    id: Schemas.CellId.make(id),
    code,
    name: "_",
    config: {
      column: null,
      disabled: false,
      hide_code: false,
      expand_output: false,
    },
  };
}

export function host(...cells: Cell[]): Revision {
  const notebookId = Schemas.NotebookId.make("test");
  const order = cells.map(({ id }) => id);

  return {
    document: {
      notebook_id: notebookId,
      order,
      order_etag: Schemas.Etag.make(JSON.stringify(order)),
      app_config: {},
      app_config_etag: Schemas.Etag.make("{}"),
      etag: Schemas.Etag.make(JSON.stringify(cells)),
      saved_etag: null,
      version: 1,
    },
    cells: HashMap.fromIterable(
      cells.map((cell) => [
        cell.id,
        {
          ...cell,
          notebook_id: notebookId,
          code_fingerprint: Schemas.CodeFingerprint.make(
            JSON.stringify(cell.code),
          ),
          etag: Schemas.Etag.make(JSON.stringify(cell)),
          version: 1,
        },
      ]),
    ),
  };
}
