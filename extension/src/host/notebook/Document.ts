/** Confirmed host records for one client. A snapshot becomes usable at ready.
 * Live cell records are staged until the document that closes their edit.
 */
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import * as S from "@marimo-team/host-protocol/Schemas";
import { HashMap, Option, Schema } from "effect";

export const Revision = Schema.Struct({
  document: S.Document,
  cells: Schema.HashMap(S.CellId, S.Cell),
});
export type Revision = typeof Revision.Type;

export const Model = Schema.Struct({
  live: Schema.Boolean,
  notebook: Schema.Option(S.Notebook),
  staged: Schema.Struct({
    document: Schema.Option(S.Document),
    cells: Revision.fields.cells,
  }),
  revision: Schema.Option(Revision),
});
export type Model = typeof Model.Type;
export const empty = Model.make({
  live: false,
  notebook: Option.none(),
  staged: { document: Option.none(), cells: HashMap.empty() },
  revision: Option.none(),
});
function confirm(model: Model): Model {
  const { document, cells } = model.staged;
  const { revision } = model;
  if (
    Option.isNone(document) ||
    (Option.isSome(revision) &&
      revision.value.document === document.value &&
      revision.value.cells === cells)
  )
    return model;
  return {
    ...model,
    revision: Option.some({ document: document.value, cells }),
  };
}

export function update(model: Model, event: Notebook.StreamEvent): Model {
  const { staged } = model;
  switch (event.event) {
    case "reset":
    case "notebook.removed":
      return empty;
    case "ready":
      return confirm({ ...model, live: true });
    case "notebook":
      return { ...model, notebook: Option.some(event.data.notebook) };
    case "cell": {
      const { cell } = event.data;
      return {
        ...model,
        staged: { ...staged, cells: HashMap.set(staged.cells, cell.id, cell) },
      };
    }
    case "cell.removed":
      return {
        ...model,
        staged: {
          ...staged,
          cells: HashMap.remove(staged.cells, event.data.id),
        },
      };
    case "document": {
      const next = {
        ...model,
        staged: { ...staged, document: Option.some(event.data.document) },
      };
      return model.live ? confirm(next) : next;
    }
    default:
      return model;
  }
}
