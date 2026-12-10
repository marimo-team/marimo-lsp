/** Confirmed host records for one client. A snapshot becomes usable at ready.
 * Live cell records are staged until the document that closes their edit.
 */
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { HashMap, Option, Schema } from "effect";

export type CellId = typeof Schemas.CellId.Type;
type ExecutionId = typeof Schemas.ExecutionId.Type;

export const Revision = Schema.Struct({
  document: Schemas.Document,
  cells: Schema.HashMap(Schemas.CellId, Schemas.Cell),
});
export type Revision = typeof Revision.Type;

const Items = Schema.Struct({
  execution: Schema.Option(Schemas.Execution),
  output: Schema.Option(Schemas.Output),
  consoles: Schema.HashMap(Schemas.ItemId, Schemas.Console),
});
type Items = typeof Items.Type;

function hasExecution(items: Items): items is Items & {
  readonly execution: Option.Some<typeof Schemas.Execution.Type>;
} {
  return Option.isSome(items.execution);
}

export const ExecutionItems = Items.pipe(Schema.refine(hasExecution));
export type ExecutionItems = typeof ExecutionItems.Type;

export const Model = Schema.Struct({
  live: Schema.Boolean,
  notebook: Schema.Option(Schemas.Notebook),
  staged: Schema.Struct({
    document: Schema.Option(Schemas.Document),
    cells: Revision.fields.cells,
  }),
  revision: Schema.Option(Revision),
  runtime: Schema.Option(Schemas.Runtime),
  runs: Schema.HashMap(Schemas.RunId, Schemas.Run),
  results: Schema.HashMap(Schemas.ExecutionId, Items),
  executionsByCell: Schema.HashMap(
    Schemas.CellId,
    Schema.Array(Schemas.ExecutionId),
  ),
  consoleOwners: Schema.HashMap(Schemas.ItemId, Schemas.ExecutionId),
});
export type Model = typeof Model.Type;

export const empty = Model.make({
  live: false,
  notebook: Option.none(),
  staged: { document: Option.none(), cells: HashMap.empty() },
  revision: Option.none(),
  runtime: Option.none(),
  runs: HashMap.empty(),
  results: HashMap.empty(),
  executionsByCell: HashMap.empty(),
  consoleOwners: HashMap.empty(),
});

function items(model: Model, id: ExecutionId): Items {
  return Option.getOrElse(HashMap.get(model.results, id), () => ({
    execution: Option.none(),
    output: Option.none(),
    consoles: HashMap.empty(),
  }));
}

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
    case "runtime":
      return { ...model, runtime: Option.some(event.data.runtime) };
    case "runtime.removed": {
      if (
        Option.isNone(model.runtime) ||
        model.runtime.value.id !== event.data.id
      )
        return model;
      return { ...model, runtime: Option.none() };
    }
    case "run":
      return {
        ...model,
        runs: HashMap.set(model.runs, event.data.run.id, event.data.run),
      };
    case "run.removed":
      return { ...model, runs: HashMap.remove(model.runs, event.data.id) };
    case "execution": {
      const { execution } = event.data;
      const { cell_id, id } = execution;
      const group = items(model, id);
      return {
        ...model,
        results: HashMap.set(model.results, id, {
          ...group,
          execution: Option.some(execution),
        }),
        executionsByCell:
          cell_id && Option.isNone(group.execution)
            ? HashMap.set(model.executionsByCell, cell_id, [
                ...Option.getOrElse(
                  HashMap.get(model.executionsByCell, cell_id),
                  () => [],
                ),
                id,
              ])
            : model.executionsByCell,
      };
    }
    case "execution.removed": {
      const { id } = event.data;
      const maybeGroup = HashMap.get(model.results, id);
      if (Option.isNone(maybeGroup)) return model;
      const group = maybeGroup.value;
      let executionsByCell = model.executionsByCell;
      const cell = Option.flatMapNullishOr(
        group.execution,
        ({ cell_id }) => cell_id,
      );
      if (Option.isSome(cell)) {
        const remaining = HashMap.getUnsafe(
          executionsByCell,
          cell.value,
        ).filter((executionId) => executionId !== id);
        executionsByCell = remaining.length
          ? HashMap.set(executionsByCell, cell.value, remaining)
          : HashMap.remove(executionsByCell, cell.value);
      }
      return {
        ...model,
        executionsByCell,
        consoleOwners: HashMap.removeMany(
          model.consoleOwners,
          HashMap.keys(group.consoles),
        ),
        results: HashMap.remove(model.results, id),
      };
    }
    case "output": {
      const { output } = event.data;
      return {
        ...model,
        results: HashMap.set(model.results, output.execution_id, {
          ...items(model, output.execution_id),
          output: Option.some(output),
        }),
      };
    }
    case "console": {
      const entry = event.data.console;
      const group = items(model, entry.execution_id);
      return {
        ...model,
        results: HashMap.set(model.results, entry.execution_id, {
          ...group,
          consoles: HashMap.set(group.consoles, entry.id, entry),
        }),
        consoleOwners: HashMap.set(
          model.consoleOwners,
          entry.id,
          entry.execution_id,
        ),
      };
    }
    case "console.removed": {
      const maybeId = HashMap.get(model.consoleOwners, event.data.id);
      if (Option.isNone(maybeId)) return model;
      const id = maybeId.value;
      const group = items(model, id);
      const next = {
        ...group,
        consoles: HashMap.remove(group.consoles, event.data.id),
      };
      return {
        ...model,
        results: HashMap.set(model.results, id, next),
        consoleOwners: HashMap.remove(model.consoleOwners, event.data.id),
      };
    }
    default:
      return model;
  }
}

/** A queued rerun and its predecessor's output can both belong to this cell. */
export function resultsFor(model: Model, cell: CellId) {
  return Option.getOrElse(HashMap.get(model.executionsByCell, cell), () => [])
    .map((id) => HashMap.getUnsafe(model.results, id))
    .filter(hasExecution);
}

/** Resolve removals while the previous model still knows their owner. */
export function affectedCell(
  before: Model,
  event: Notebook.StreamEvent,
): CellId | undefined {
  let execution = Option.none<ExecutionId>();
  switch (event.event) {
    case "execution":
      return event.data.execution.cell_id ?? undefined;
    case "execution.removed":
      execution = Option.some(event.data.id);
      break;
    case "output":
      execution = Option.some(event.data.output.execution_id);
      break;
    case "console":
      execution = Option.some(event.data.console.execution_id);
      break;
    case "console.removed":
      execution = HashMap.get(before.consoleOwners, event.data.id);
      break;
    default:
      return undefined;
  }
  return Option.getOrUndefined(
    Option.flatMap(execution, (id) =>
      Option.flatMapNullishOr(
        Option.flatMap(
          HashMap.get(before.results, id),
          (group) => group.execution,
        ),
        ({ cell_id }) => cell_id,
      ),
    ),
  );
}
