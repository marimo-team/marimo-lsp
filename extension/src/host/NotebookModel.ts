/** Confirmed host records for one client. A snapshot becomes usable at ready.
 * Live cell records are staged until the document that closes their edit.
 */
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import * as S from "@marimo-team/host-protocol/Schemas";
import { absurd, HashMap, Option, Schema } from "effect";

export type CellId = typeof S.CellId.Type;
type ExecutionId = typeof S.ExecutionId.Type;
type ItemId = typeof S.ItemId.Type;

export const Message = Schema.TaggedUnion({
  ReceivedNotebook: { notebook: S.Notebook },
  RemovedNotebook: { id: S.NotebookId },
  ReceivedDocument: { document: S.Document },
  ReceivedCell: { cell: S.Cell },
  RemovedCell: { id: S.CellId },
  ReceivedRuntime: { runtime: S.Runtime },
  RemovedRuntime: { id: S.RuntimeId },
  ReceivedRun: { run: S.Run },
  RemovedRun: { id: S.RunId },
  ReceivedExecution: { execution: S.Execution },
  RemovedExecution: { id: S.ExecutionId },
  ReceivedConsole: { console: S.Console },
  RemovedConsole: { id: S.ItemId },
  ReceivedOutput: { output: S.Output },
  ReceivedReady: {},
  ReceivedReset: {},
  Disconnected: {},
});
export type Message = typeof Message.Type;
export type ResultMessage = Extract<
  Message,
  {
    _tag:
      | "ReceivedExecution"
      | "RemovedExecution"
      | "ReceivedConsole"
      | "RemovedConsole"
      | "ReceivedOutput";
  }
>;

export function received(event: Notebook.StreamEvent): Message | undefined {
  switch (event.event) {
    case "notebook":
      return Message.cases.ReceivedNotebook.make(event.data);
    case "notebook.removed":
      return Message.cases.RemovedNotebook.make(event.data);
    case "document":
      return Message.cases.ReceivedDocument.make(event.data);
    case "cell":
      return Message.cases.ReceivedCell.make(event.data);
    case "cell.removed":
      return Message.cases.RemovedCell.make(event.data);
    case "runtime":
      return Message.cases.ReceivedRuntime.make(event.data);
    case "runtime.removed":
      return Message.cases.RemovedRuntime.make(event.data);
    case "run":
      return Message.cases.ReceivedRun.make(event.data);
    case "run.removed":
      return Message.cases.RemovedRun.make(event.data);
    case "execution":
      return Message.cases.ReceivedExecution.make(event.data);
    case "execution.removed":
      return Message.cases.RemovedExecution.make(event.data);
    case "output":
      return Message.cases.ReceivedOutput.make(event.data);
    case "console":
      return Message.cases.ReceivedConsole.make(event.data);
    case "console.removed":
      return Message.cases.RemovedConsole.make(event.data);
    case "reset":
      return Message.cases.ReceivedReset.make({});
    case "ready":
      return Message.cases.ReceivedReady.make({});
    default:
      return undefined;
  }
}
export interface Revision {
  readonly document: typeof S.Document.Type;
  readonly cells: HashMap.HashMap<CellId, typeof S.Cell.Type>;
}

interface Items {
  readonly execution?: typeof S.Execution.Type;
  readonly output?: typeof S.Output.Type;
  readonly consoles: HashMap.HashMap<ItemId, typeof S.Console.Type>;
}

export interface ExecutionResult extends Items {
  readonly execution: typeof S.Execution.Type;
}

export interface Model {
  readonly live: boolean;
  readonly notebook?: typeof S.Notebook.Type;
  readonly revision?: Revision;
  readonly document?: typeof S.Document.Type;
  readonly cells: Revision["cells"];
  readonly runtime?: typeof S.Runtime.Type;
  readonly runs: HashMap.HashMap<typeof S.RunId.Type, typeof S.Run.Type>;
  readonly results: HashMap.HashMap<ExecutionId, Items>;
  readonly executionsByCell: HashMap.HashMap<CellId, readonly ExecutionId[]>;
  readonly consoleOwners: HashMap.HashMap<ItemId, ExecutionId>;
}

export const empty: Model = {
  live: false,
  cells: HashMap.empty(),
  runs: HashMap.empty(),
  results: HashMap.empty(),
  executionsByCell: HashMap.empty(),
  consoleOwners: HashMap.empty(),
};

function get<K, V>(map: HashMap.HashMap<K, V>, key: K) {
  return Option.getOrUndefined(HashMap.get(map, key));
}

function items(model: Model, id: ExecutionId): Items {
  return get(model.results, id) ?? { consoles: HashMap.empty() };
}

function confirm(model: Model): Model {
  const { document, cells, revision } = model;
  if (
    !document ||
    (revision?.document === document && revision.cells === cells)
  )
    return model;
  return { ...model, revision: { document, cells } };
}

export function update(model: Model, message: Message): Model {
  switch (message._tag) {
    case "ReceivedReset":
    case "RemovedNotebook":
      return empty;
    case "Disconnected":
      return { ...model, live: false };
    case "ReceivedReady":
      return confirm({ ...model, live: true });
    case "ReceivedNotebook":
      return { ...model, notebook: message.notebook };
    case "ReceivedCell":
      return {
        ...model,
        cells: HashMap.set(model.cells, message.cell.id, message.cell),
      };
    case "RemovedCell":
      return { ...model, cells: HashMap.remove(model.cells, message.id) };
    case "ReceivedDocument": {
      const next = { ...model, document: message.document };
      return model.live ? confirm(next) : next;
    }
    case "ReceivedRuntime":
      return { ...model, runtime: message.runtime };
    case "RemovedRuntime": {
      if (model.runtime?.id !== message.id) return model;
      const { runtime: _, ...rest } = model;
      return rest;
    }
    case "ReceivedRun":
      return {
        ...model,
        runs: HashMap.set(model.runs, message.run.id, message.run),
      };
    case "RemovedRun":
      return { ...model, runs: HashMap.remove(model.runs, message.id) };
    default:
      return updateResults(model, message);
  }
}

function updateResults(model: Model, message: ResultMessage): Model {
  switch (message._tag) {
    case "ReceivedExecution": {
      const { execution } = message;
      const { cell_id, id } = execution;
      const group = items(model, id);
      return {
        ...model,
        results: HashMap.set(model.results, id, { ...group, execution }),
        executionsByCell:
          cell_id && !group.execution
            ? HashMap.set(model.executionsByCell, cell_id, [
                ...(get(model.executionsByCell, cell_id) ?? []),
                id,
              ])
            : model.executionsByCell,
      };
    }
    case "RemovedExecution": {
      const group = get(model.results, message.id);
      if (!group) return model;
      let executionsByCell = model.executionsByCell;
      const cell = group.execution?.cell_id;
      if (cell) {
        const remaining = HashMap.getUnsafe(executionsByCell, cell).filter(
          (id) => id !== message.id,
        );
        executionsByCell = remaining.length
          ? HashMap.set(executionsByCell, cell, remaining)
          : HashMap.remove(executionsByCell, cell);
      }
      return {
        ...model,
        executionsByCell,
        consoleOwners: HashMap.removeMany(
          model.consoleOwners,
          HashMap.keys(group.consoles),
        ),
        results: HashMap.remove(model.results, message.id),
      };
    }
    case "ReceivedOutput": {
      const { output } = message;
      return {
        ...model,
        results: HashMap.set(model.results, output.execution_id, {
          ...items(model, output.execution_id),
          output,
        }),
      };
    }
    case "ReceivedConsole": {
      const entry = message.console;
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
    case "RemovedConsole": {
      const id = get(model.consoleOwners, message.id);
      if (!id) return model;
      const group = items(model, id);
      const next = {
        ...group,
        consoles: HashMap.remove(group.consoles, message.id),
      };
      return {
        ...model,
        results: HashMap.set(model.results, id, next),
        consoleOwners: HashMap.remove(model.consoleOwners, message.id),
      };
    }
    default:
      return absurd(message);
  }
}

/** A queued rerun and its predecessor's output can both belong to this cell. */
export function resultsFor(model: Model, cell: CellId) {
  return (get(model.executionsByCell, cell) ?? [])
    .map((id) => HashMap.getUnsafe(model.results, id))
    .filter((group): group is ExecutionResult => group.execution !== undefined);
}

/** Resolve removals while the previous model still knows their owner. */
export function affectedCell(
  before: Model,
  message: Message,
): CellId | undefined {
  let execution: ExecutionId | undefined;
  switch (message._tag) {
    case "ReceivedExecution":
      return message.execution.cell_id ?? undefined;
    case "RemovedExecution":
      execution = message.id;
      break;
    case "ReceivedOutput":
      execution = message.output.execution_id;
      break;
    case "ReceivedConsole":
      execution = message.console.execution_id;
      break;
    case "RemovedConsole":
      execution = get(before.consoleOwners, message.id);
      break;
    default:
      return undefined;
  }
  return execution
    ? (get(before.results, execution)?.execution?.cell_id ?? undefined)
    : undefined;
}
