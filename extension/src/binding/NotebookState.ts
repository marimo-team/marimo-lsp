/**
 * What one notebook's host stream has confirmed, as a pure fold.
 *
 * The stream's events become messages, and `update` folds each into the
 * model. Nothing here talks to VS Code or the host: `Executions` follows the
 * stream and draws the model, and the controllers send the host requests.
 * The extension keeps no execution state besides this fold, and `reset`
 * drops it.
 *
 * The model holds what VS Code shows of execution: the runtime, each
 * execution, and what executions produced. The document is VS Code's own,
 * so cells and the document are not held here; neither are runs, inputs,
 * variables, or attachments, which nothing in VS Code shows yet.
 */
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data } from "effect";

type Runtime = typeof Schemas.Runtime.Type;
type Execution = typeof Schemas.Execution.Type;
type Output = typeof Schemas.Output.Type;
type Console = typeof Schemas.Console.Type;

export type Message = Data.TaggedEnum<{
  ReceivedRuntime: { readonly runtime: Runtime };
  ReceivedRuntimeRemoved: { readonly id: string };
  ReceivedExecution: { readonly execution: Execution };
  ReceivedExecutionRemoved: { readonly id: string };
  ReceivedOutput: { readonly output: Output };
  ReceivedConsole: { readonly console: Console };
  ReceivedConsoleRemoved: { readonly id: string };
  ReceivedReady: {};
  ReceivedReset: {};
}>;
export const Message = Data.taggedEnum<Message>();

export interface Model {
  /** Whether the stream has caught up with the host. */
  readonly synced: boolean;
  readonly runtime: Runtime | null;
  readonly executions: ReadonlyMap<string, Execution>;
  /** Each execution's output, by execution id. */
  readonly outputs: ReadonlyMap<string, Output>;
  readonly consoles: ReadonlyMap<string, Console>;
}

export const empty: Model = {
  synced: false,
  runtime: null,
  executions: new Map(),
  outputs: new Map(),
  consoles: new Map(),
};

const set = <V>(map: ReadonlyMap<string, V>, key: string, value: V) =>
  new Map(map).set(key, value);

const remove = <V>(map: ReadonlyMap<string, V>, key: string) => {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** The message an event carries, if this model holds what it describes. */
export const messageOf = (event: Notebook.StreamEvent): Message | undefined => {
  switch (event.event) {
    case "runtime":
      return Message.ReceivedRuntime({ runtime: event.data.runtime });
    case "runtime.removed":
      return Message.ReceivedRuntimeRemoved({ id: event.data.id });
    case "execution":
      return Message.ReceivedExecution({ execution: event.data.execution });
    case "execution.removed":
      return Message.ReceivedExecutionRemoved({ id: event.data.id });
    case "output":
      return Message.ReceivedOutput({ output: event.data.output });
    case "console":
      return Message.ReceivedConsole({ console: event.data.console });
    case "console.removed":
      return Message.ReceivedConsoleRemoved({ id: event.data.id });
    case "ready":
      return Message.ReceivedReady();
    case "reset":
      return Message.ReceivedReset();
    default:
      return undefined;
  }
};

export const update = (model: Model, message: Message): Model =>
  Message.$match(message, {
    ReceivedRuntime: ({ runtime }) => ({ ...model, runtime }),
    ReceivedRuntimeRemoved: ({ id }) =>
      model.runtime?.id === id ? { ...model, runtime: null } : model,
    ReceivedExecution: ({ execution }) => ({
      ...model,
      executions: set(model.executions, execution.id, execution),
    }),
    ReceivedExecutionRemoved: ({ id }) => ({
      ...model,
      executions: remove(model.executions, id),
      outputs: remove(model.outputs, id),
      consoles: new Map(
        [...model.consoles].filter(([, item]) => item.execution_id !== id),
      ),
    }),
    ReceivedOutput: ({ output }) => ({
      ...model,
      outputs: set(model.outputs, output.execution_id, output),
    }),
    ReceivedConsole: ({ console }) => ({
      ...model,
      consoles: set(model.consoles, console.id, console),
    }),
    ReceivedConsoleRemoved: ({ id }) => ({
      ...model,
      consoles: remove(model.consoles, id),
    }),
    ReceivedReady: () => ({ ...model, synced: true }),
    ReceivedReset: () => empty,
  });

/** What one cell shows: its latest execution, and what it produced. */
export interface CellView {
  readonly execution: Execution;
  readonly output: Output | undefined;
  /** In the order the execution wrote them. */
  readonly console: ReadonlyArray<Console>;
}

/**
 * The view of each cell that has run, by cell id.
 *
 * A cell shows its latest execution. Executions arrive in the order the
 * host made them, so the last one seen for a cell is its latest.
 */
export const cellViews = (model: Model): ReadonlyMap<string, CellView> => {
  const views = new Map<string, CellView>();
  const consoles = new Map<string, Console[]>();
  for (const item of model.consoles.values()) {
    const list = consoles.get(item.execution_id) ?? [];
    list.push(item);
    consoles.set(item.execution_id, list);
  }
  for (const execution of model.executions.values()) {
    if (execution.cell_id === null) continue;
    views.set(execution.cell_id, {
      execution,
      output: model.outputs.get(execution.id),
      console: (consoles.get(execution.id) ?? []).sort((a, b) => a.seq - b.seq),
    });
  }
  return views;
};
