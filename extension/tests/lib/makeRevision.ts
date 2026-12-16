import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { HashMap } from "effect";

import type { Cell } from "../../src/binding/notebook/Reconcile.ts";
import type { Revision } from "../../src/host/notebook/planCellEdit.ts";

/** Builds a test revision with etags that change with cell content and order. */
export function makeRevision(...cells: Cell[]): Revision {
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
