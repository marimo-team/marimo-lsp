/**
 * Translates marimo events into reports using the host's IDs and source fingerprints.
 * @module
 */
import { type Notebook, Schemas } from "@marimo-team/host-protocol";
import { Effect } from "effect";

import * as Code from "../../Code.ts";
import * as Runtimes from "../Protocol.ts";
import { Unavailable } from "./Unavailable.ts";

type RunId = typeof Schemas.RunId.Type;
type ExecutionId = typeof Schemas.ExecutionId.Type;
type ItemId = typeof Schemas.ItemId.Type;
type CellId = typeof Schemas.CellId.Type;
type Fingerprint = typeof Schemas.CodeFingerprint.Type;
type Work = Extract<Runtimes.Command, { _tag: "Run" | "Execute" }>;

// A dependency or a removal can refer to an ID long after its first appearance.
function ids<A extends string>(prefix: string, make: (value: string) => A) {
  const values = new Map<A, A>();
  return (inner: A) => {
    let id = values.get(inner);
    if (id === undefined) {
      id = make(`${prefix}_${values.size}`);
      values.set(inner, id);
    }
    return id;
  };
}

/** Keeps identities stable across reports from one private server. */
export function make(options: {
  readonly notebook: typeof Schemas.NotebookId.Type;
  readonly runtime: typeof Schemas.RuntimeId.Type;
  readonly serverRuntime: typeof Schemas.RuntimeId.Type;
}) {
  const runtime = options.runtime;
  const executionId = ids<ExecutionId>(`exec_${runtime}`, (id) => Schemas.ExecutionId.make(id));
  const itemId = ids<ItemId>(`item_${runtime}`, (id) => Schemas.ItemId.make(id));

  const runs = new Map<RunId, RunId>();
  const serverRuns = new Map<RunId, RunId>();
  const serverInputs = new Map<ItemId, ItemId>();
  const submissions = new Map<string, Work>();

  const sources = new Map<CellId, string>();
  const fingerprints = new Map<ExecutionId, Fingerprint>();
  const cancellations = new Map<string, string>();

  // The event stream can beat the HTTP response. Both carry the server's run ID.
  const bind = (inner: RunId, outer: RunId) => {
    runs.set(inner, outer);
    serverRuns.set(outer, inner);
  };

  const revision = (value: typeof Schemas.Revision.Type) => ({
    ...value,
    execution_id: executionId(value.execution_id),
  });

  const item = <A extends { id: ItemId; execution_id: ExecutionId }>(value: A) => ({
    ...value,
    id: itemId(value.id),
    execution_id: executionId(value.execution_id),
  });

  const translateExecution = Effect.fnUntraced(function* (
    execution: typeof Schemas.Execution.Type,
  ) {
    const id = executionId(execution.id);
    const run = execution.run_id && runs.get(execution.run_id);
    if (!run) {
      return yield* new Unavailable({ message: "The server sent an execution without its run." });
    }

    let fingerprint = fingerprints.get(id);
    if (!fingerprint) {
      const submission = submissions.get(run);
      if (execution.cell_id !== null) {
        if (submission?._tag === "Run") {
          fingerprint = submission.cells.find(
            (cell) => cell.id === execution.cell_id,
          )?.code_fingerprint;
        }
        // Scratch code and runtime-initiated runs can trigger a cell on the server.
        const source = sources.get(execution.cell_id);
        if (!fingerprint && source !== undefined) {
          fingerprint = (yield* Code.identify(source)).fingerprint;
        }
      } else if (submission?.run.origin.kind === "code") {
        fingerprint = (yield* Code.identify(submission.run.origin.code)).fingerprint;
      }
      if (!fingerprint) {
        return yield* new Unavailable({
          message: "The server did not provide the executed source.",
        });
      }
      fingerprints.set(id, fingerprint);
    }

    let state = execution.state;
    if (state.status === "completed") {
      const depends_on = Object.fromEntries(
        Object.entries(state.depends_on).map(([name, value]) => [name, value && revision(value)]),
      );
      state = { ...state, depends_on };
    }

    return {
      ...execution,
      id,
      runtime_id: runtime,
      run_id: run,
      caused_by_id: execution.caused_by_id && executionId(execution.caused_by_id),
      code_fingerprint: fingerprint,
      state,
    };
  });

  const record = (event: Runtimes.ExecutionEvent): Runtimes.Report => ({ _tag: "Record", event });

  const translate = Effect.fnUntraced(function* (event: Notebook.StreamEvent) {
    // The host restores its own results. A server snapshot can contain cached
    // executions without runs, and even list their items first.
    if (event.id === undefined && Runtimes.isExecutionEventName(event.event)) {
      return undefined;
    }

    switch (event.event) {
      case "runtime": {
        const runtime = event.data.runtime;
        if (runtime.id !== options.serverRuntime) {
          return yield* new Unavailable({ message: "The server replaced the kernel." });
        }
        const state = runtime.state;

        if (state.status === "ready") {
          return Runtimes.Report.cases.Ready.make({ marimoVersion: runtime.marimo_version });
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

      case "cell": {
        const cell = event.data.cell;
        if (cell.code !== null) {
          sources.set(cell.id, cell.code);
        }
        return undefined;
      }

      case "cell.removed":
        sources.delete(event.data.id);
        return undefined;

      case "run": {
        const inner = event.data.run;
        const submission = submissions.get(event.data.request_id ?? "");

        let id = runs.get(inner.id);
        if (!id) {
          id = submission?.run.id ?? Schemas.RunId.make(`run_${runtime}_${runs.size}`);
          bind(inner.id, id);
        }

        if (inner.state.status === "completed") {
          submissions.delete(id);
        }

        const run = submission?.run ?? {
          ...inner,
          id,
          notebook_id: options.notebook,
          runtime_id: runtime,
          origin: { kind: "runtime" } as const,
        };
        return record({ event: "run", data: { run: { ...run, state: inner.state } } });
      }

      case "run.removed": {
        const id = runs.get(event.data.id);
        if (!id) {
          return undefined;
        }
        serverRuns.delete(id);
        return record({ event: "run.removed", data: { id } });
      }

      case "execution": {
        const execution = yield* translateExecution(event.data.execution);
        return record({ event: "execution", data: { execution } });
      }

      case "execution.removed": {
        const id = executionId(event.data.id);
        fingerprints.delete(id);
        return record({ event: "execution.removed", data: { id } });
      }

      case "output":
        return record({ event: "output", data: { output: item(event.data.output) } });

      case "console":
        return record({ event: "console", data: { console: item(event.data.console) } });

      case "input": {
        const input = item(event.data.input);

        if (input.status === "pending") {
          serverInputs.set(input.id, event.data.input.id);
        } else {
          serverInputs.delete(input.id);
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
        const variable = { ...item(value), revision: revision(value.revision) };
        return record({ event: "variable", data: { variable } });
      }

      case "console.removed":
      case "variable.removed":
        return record({ event: event.event, data: { id: itemId(event.data.id) } });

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

  return { translate, bind, serverRuns, serverInputs, submissions, cancellations };
}
