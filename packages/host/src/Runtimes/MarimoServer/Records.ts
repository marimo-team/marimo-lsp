/**
 * Matches host commands to server events and translates the results into host records.
 * @module
 */
import { type Notebook, Schemas } from "@marimo-team/host-protocol";
import { Effect } from "effect";

import * as Code from "../../Code.ts";
import * as Runtimes from "../Protocol.ts";
import { type Connection, Unavailable } from "./Client.ts";

type RunId = typeof Schemas.RunId.Type;
type ExecutionId = typeof Schemas.ExecutionId.Type;
type ItemId = typeof Schemas.ItemId.Type;
type CellId = typeof Schemas.CellId.Type;
type Execution = typeof Schemas.Execution.Type;
type Fingerprint = typeof Schemas.CodeFingerprint.Type;
type RunCommand = Extract<Runtimes.Command, { _tag: "Run" | "Execute" }>;
type ControlCommand = Extract<Runtimes.Command, { _tag: "Cancel" | "Interrupt" | "Reply" }>;

// A dependency or a removal can refer to an ID long after its first appearance.
function makeIdLookup<A extends string>(prefix: string, make: (value: string) => A) {
  const values = new Map<A, A>();
  return (serverId: A) => {
    let id = values.get(serverId);
    if (id === undefined) {
      id = make(`${prefix}_${values.size}`);
      values.set(serverId, id);
    }
    return id;
  };
}

/**
 * Tracks IDs and source fingerprints for one runtime.
 *
 * A host run can appear on the event stream before its request returns.
 * The server echoes the host run ID as the request ID, so either the first
 * event or the response can establish the mapping. Runs started by the
 * kernel get a new host ID when they first appear.
 */
export function make(options: {
  readonly notebook: typeof Schemas.NotebookId.Type;
  readonly runtime: typeof Schemas.RuntimeId.Type;
  readonly serverRuntime: typeof Schemas.RuntimeId.Type;
}) {
  const runtime = options.runtime;
  const hostExecutionId = makeIdLookup<ExecutionId>(`exec_${runtime}`, (id) =>
    Schemas.ExecutionId.make(id),
  );
  const hostItemId = makeIdLookup<ItemId>(`item_${runtime}`, (id) => Schemas.ItemId.make(id));

  const hostRunIds = new Map<RunId, RunId>();
  const serverRunIds = new Map<RunId, RunId>();
  const serverInputIds = new Map<ItemId, ItemId>();
  const submissions = new Map<string, RunCommand>();

  const serverCells = new Map<CellId, typeof Schemas.Cell.Type>();
  const kernelFingerprints = new Map<CellId, { server: Fingerprint; host: Fingerprint }>();
  const executionFingerprints = new Map<ExecutionId, Fingerprint>();
  const cancellations = new Map<string, string>();

  const bindRun = (serverId: RunId, hostId: RunId) => {
    hostRunIds.set(serverId, hostId);
    serverRunIds.set(hostId, serverId);
  };

  const trackRun = Effect.fnUntraced(function* <E>(
    command: RunCommand,
    request: Effect.Effect<typeof Schemas.Run.Type, E>,
  ) {
    const id = command.run.id;
    submissions.set(id, command);
    const accepted = yield* request.pipe(
      Effect.tapError(() => Effect.sync(() => submissions.delete(id))),
    );
    bindRun(accepted.id, id);
  });

  const sendControl = Effect.fnUntraced(function* (server: Connection, command: ControlCommand) {
    if (command._tag === "Reply") {
      const input = serverInputIds.get(command.input);
      if (input) yield* server.reply(input, command.value);
      return;
    }

    // The server echoes this key when a pending input is cancelled.
    const key = `cancel_${cancellations.size}`;
    if (command._tag === "Cancel") {
      const run = serverRunIds.get(command.run);
      if (!run) return;
      cancellations.set(key, command.requestId);
      yield* server.cancel(key, run);
    } else {
      cancellations.set(key, command.requestId);
      yield* server.interrupt(key);
    }
  });

  const translateRevision = (value: typeof Schemas.Revision.Type) => ({
    ...value,
    execution_id: hostExecutionId(value.execution_id),
  });

  const translateItem = <A extends { id: ItemId; execution_id: ExecutionId }>(value: A) => ({
    ...value,
    id: hostItemId(value.id),
    execution_id: hostExecutionId(value.execution_id),
  });

  const resolveFingerprint = Effect.fnUntraced(function* (
    execution: Execution,
    submission: RunCommand | undefined,
  ) {
    const cellId = execution.cell_id;
    const server = execution.code_fingerprint;
    const origin = submission?.run.origin;

    if (cellId === null) {
      if (execution.caused_by_id === null && origin?.kind === "code") {
        return (yield* Code.identify(origin.code)).fingerprint;
      }
    } else {
      // A formatting edit can change the host fingerprint while preserving
      // Python's. Prefer the submitted source only for explicitly requested cells.
      if (
        execution.caused_by_id === null &&
        submission?._tag === "Run" &&
        origin?.kind === "cells" &&
        origin.cell_ids.includes(cellId)
      ) {
        const cell = submission.cells.find((cell) => cell.id === cellId);
        if (cell) {
          kernelFingerprints.set(cellId, { server, host: cell.code_fingerprint });
          return cell.code_fingerprint;
        }
      }

      const previous = kernelFingerprints.get(cellId);
      if (previous?.server === server) return previous.host;

      const cell = serverCells.get(cellId);
      if (cell?.code_fingerprint === server && cell.code !== null) {
        const host = (yield* Code.identify(cell.code)).fingerprint;
        kernelFingerprints.set(cellId, { server, host });
        return host;
      }
    }

    // Nested commands can execute source the host never received. Give it
    // a stable identity that cannot match a document's source fingerprint.
    return Schemas.CodeFingerprint.make(`runtime-sha256:${yield* Code.sha256(server)}`);
  });

  const translateExecution = Effect.fnUntraced(function* (execution: Execution) {
    const id = hostExecutionId(execution.id);
    const run = execution.run_id && hostRunIds.get(execution.run_id);
    if (!run) {
      return yield* new Unavailable({ message: "The server sent an execution without its run." });
    }

    // A later edit must not change the fingerprint of an execution already in progress.
    let fingerprint = executionFingerprints.get(id);
    if (!fingerprint) {
      fingerprint = yield* resolveFingerprint(execution, submissions.get(run));
      executionFingerprints.set(id, fingerprint);
    }

    let state = execution.state;
    if (state.status === "completed") {
      const depends_on = Object.fromEntries(
        Object.entries(state.depends_on).map(([name, value]) => [
          name,
          value && translateRevision(value),
        ]),
      );
      state = { ...state, depends_on };
    }

    return {
      ...execution,
      id,
      runtime_id: runtime,
      run_id: run,
      caused_by_id: execution.caused_by_id && hostExecutionId(execution.caused_by_id),
      code_fingerprint: fingerprint,
      state,
    };
  });

  const record = (event: Runtimes.ExecutionEvent): Runtimes.Report => ({ _tag: "Record", event });

  const translate = Effect.fnUntraced(function* (event: Notebook.StreamEvent) {
    // Events without a cursor belong to the startup snapshot. The host
    // restores its own results, so only live execution events can change them.
    if (event.id === undefined && Runtimes.isExecutionEventName(event.event)) {
      return undefined;
    }

    switch (event.event) {
      case "runtime": {
        const serverRuntime = event.data.runtime;
        if (serverRuntime.id !== options.serverRuntime) {
          return yield* new Unavailable({ message: "The server replaced the kernel." });
        }
        const state = serverRuntime.state;

        if (state.status === "ready") {
          return Runtimes.Report.cases.Ready.make({ marimoVersion: serverRuntime.marimo_version });
        }

        if (state.status === "starting") {
          return Runtimes.Report.cases.Starting.make({ message: state.message });
        }

        if (state.status === "ended") {
          let message = "The kernel stopped unexpectedly.";
          if (state.outcome.kind === "failed" && state.outcome.message) {
            message = state.outcome.message;
          }
          return yield* new Unavailable({ message });
        }
        return undefined;
      }

      case "runtime.removed":
      case "reset":
        return yield* new Unavailable({ message: "The server lost the runtime." });

      case "cell":
        serverCells.set(event.data.cell.id, event.data.cell);
        return undefined;

      case "cell.removed":
        serverCells.delete(event.data.id);
        kernelFingerprints.delete(event.data.id);
        return undefined;

      case "run": {
        const serverRun = event.data.run;
        const submission = submissions.get(event.data.request_id ?? "");

        let id = hostRunIds.get(serverRun.id);
        if (!id) {
          id = submission?.run.id ?? Schemas.RunId.make(`run_${runtime}_${hostRunIds.size}`);
          bindRun(serverRun.id, id);
        }

        if (serverRun.state.status === "completed") {
          submissions.delete(id);
        }

        const run = submission?.run ?? {
          ...serverRun,
          id,
          notebook_id: options.notebook,
          runtime_id: runtime,
          origin: { kind: "runtime" } as const,
        };
        return record({ event: "run", data: { run: { ...run, state: serverRun.state } } });
      }

      case "run.removed": {
        const id = hostRunIds.get(event.data.id);
        if (!id) {
          return undefined;
        }
        serverRunIds.delete(id);
        return record({ event: "run.removed", data: { id } });
      }

      case "execution": {
        const execution = yield* translateExecution(event.data.execution);
        return record({ event: "execution", data: { execution } });
      }

      case "execution.removed": {
        const id = hostExecutionId(event.data.id);
        executionFingerprints.delete(id);
        return record({ event: "execution.removed", data: { id } });
      }

      case "output":
        return record({ event: "output", data: { output: translateItem(event.data.output) } });

      case "console":
        return record({ event: "console", data: { console: translateItem(event.data.console) } });

      case "input": {
        const input = translateItem(event.data.input);

        if (input.status === "pending") {
          serverInputIds.set(input.id, event.data.input.id);
        } else {
          serverInputIds.delete(input.id);
        }

        const translated = { event: "input", data: { input } } as const;
        const cancelledBy = cancellations.get(event.data.request_id ?? "");
        if (input.status === "cancelled" && cancelledBy) {
          return { _tag: "Record", event: translated, cancelledBy } as const;
        }
        return record(translated);
      }

      case "variable": {
        const value = event.data.variable;
        const variable = { ...translateItem(value), revision: translateRevision(value.revision) };
        return record({ event: "variable", data: { variable } });
      }

      case "console.removed":
      case "variable.removed":
        return record({ event: event.event, data: { id: hostItemId(event.data.id) } });

      case "notebook.removed":
        return yield* new Unavailable({ message: "The server closed the notebook." });

      case "attachment":
      case "attachment.removed":
      case "custom":
      case "notebook":
      case "document":
      case "ready":
        return undefined;
      default:
        return event satisfies never;
    }
  });

  return { translate, trackRun, sendControl };
}
