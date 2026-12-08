/** Resolve the host's execution and item references separately for each subscription. */
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Stream } from "effect";
import type * as vscode from "vscode";

type RecordEvent = Extract<
  Notebook.StreamEvent,
  {
    event:
      | "execution"
      | "execution.removed"
      | "output"
      | "console"
      | "console.removed";
  }
>;
type ExecutionId = typeof Schemas.ExecutionId.Type;
type CellId = typeof Schemas.CellId.Type;

export interface CellEvent {
  readonly cell: vscode.NotebookCell;
  readonly event: RecordEvent;
}

/** A snapshot arrives together so a completed execution and its items paint in one operation. */
export interface Update {
  readonly snapshot: boolean;
  readonly events: readonly CellEvent[];
}

export function cellEvents<E>(
  stream: Stream.Stream<Notebook.StreamEvent, E>,
  cells: ReadonlyMap<CellId, vscode.NotebookCell>,
): Stream.Stream<Update, E> {
  return Stream.suspend(() => {
    const executions = new Map<ExecutionId, CellId>();
    const consoleOwners = new Map<typeof Schemas.ItemId.Type, ExecutionId>();
    let snapshot: RecordEvent[] | undefined = [];

    function resolve(event: RecordEvent) {
      let owner: ExecutionId | undefined;
      switch (event.event) {
        case "execution": {
          const { id, cell_id } = event.data.execution;
          if (cell_id !== null) executions.set(id, cell_id);
          owner = id;
          break;
        }
        case "execution.removed":
          owner = event.data.id;
          for (const [item, execution] of consoleOwners) {
            if (execution === owner) consoleOwners.delete(item);
          }
          break;
        case "console":
          owner = event.data.console.execution_id;
          consoleOwners.set(event.data.console.id, owner);
          break;
        case "console.removed":
          owner = consoleOwners.get(event.data.id);
          consoleOwners.delete(event.data.id);
          break;
        case "output":
          owner = event.data.output.execution_id;
          break;
      }
      const id = owner && executions.get(owner);
      if (event.event === "execution.removed") executions.delete(event.data.id);
      const cell = id && cells.get(id);
      return cell && cell.index >= 0 ? [{ cell, event }] : [];
    }

    return stream.pipe(
      Stream.map((event): Update[] => {
        switch (event.event) {
          case "reset":
            executions.clear();
            consoleOwners.clear();
            snapshot = [];
            return [];
          case "ready": {
            if (!snapshot) return [];
            // References may precede their execution in a snapshot.
            const records = snapshot;
            snapshot = undefined;
            const events = records
              .filter((e) => e.event === "execution")
              .flatMap(resolve)
              .concat(
                records.filter((e) => e.event !== "execution").flatMap(resolve),
              );
            return [{ snapshot: true, events }];
          }
          case "execution":
          case "execution.removed":
          case "console":
          case "console.removed":
          case "output":
            if (snapshot) {
              snapshot.push(event);
              return [];
            }
            return [{ snapshot: false, events: resolve(event) }];
          default:
            return [];
        }
      }),
      Stream.flattenIterable,
    );
  });
}
