/**
 * Associates kernel execution records with cells in one open VS Code notebook.
 *
 * @module
 *
 * A cell keeps its ID when it moves. Kernel output refers to an execution ID,
 * so the model can attach the output to the right cell even if the execution
 * record arrives later.
 */
import * as S from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Data,
  Deferred,
  Exit,
  Scope,
  Semaphore,
  PubSub,
  Ref,
  Stream,
  Effect,
  Equal,
  HashMap,
  Option,
  Schema,
  SubscriptionRef,
} from "effect";
import { SecureRandom } from "effect/crypto";
import type * as vscode from "vscode";

import { LanguageId } from "../../constants.ts";
import * as Kernel from "../../host/notebook/Kernel.ts";
import { LocalCell } from "../../host/notebook/planCellEdit.ts";
import * as VsCode from "../../platform/VsCode.ts";
import type * as Workspace from "../../platform/Workspace.ts";
import type {
  Client as WidgetClient,
  WidgetEvent,
} from "../../widgets/Messages.ts";
import * as WidgetState from "../../widgets/State.ts";
import { matchCells } from "./matchCells.ts";
import { type Changes as RunChanges, ExecutionResult } from "./Run.ts";

type CellId = typeof S.CellId.Type;
type ExecutionId = typeof S.ExecutionId.Type;

/** Connects one caller to the widgets in a notebook session. */
export interface Widgets extends WidgetClient<Kernel.Error> {
  /** Captures the current state and buffers live events until the caller's scope closes. */
  readonly subscribe: Effect.Effect<
    Stream.Stream<WidgetEvent>,
    never,
    Scope.Scope
  >;
}

const isCellId = Schema.is(S.CellId);

/** Generates a UUID for each new cell unless the caller supplies a different ID generator. */
export const CellIds = Context.Reference<{ readonly create: () => CellId }>(
  "@marimo/Notebook/CellIds",
  {
    defaultValue: () => ({
      create: () => S.CellId.make(SecureRandom.uuidV4Unsafe()),
    }),
  },
);

// Output and console entries can arrive before their execution.
const ExecutionRecords = Schema.Struct({
  ...ExecutionResult.fields,
  execution: Schema.optional(S.Execution),
});
type ExecutionRecords = typeof ExecutionRecords.Type;

function hasExecution(records: ExecutionRecords): records is ExecutionResult {
  return records.execution !== undefined;
}

const decodeCells = Schema.decodeUnknownEffect(Schema.Array(LocalCell));
const Metadata = Schema.Record(Schema.String, Schema.Unknown);
const CellSnapshot = Schema.Struct({
  id: S.CellId,
  /** The live VS Code cell. Read `code` for the text captured in this snapshot. */
  cell: VsCode.Schema.NotebookCell,
  code: Schema.String,
  metadata: Metadata,
  /** The text document version when the source was read. */
  version: Schema.Number,
});
type CellSnapshot = typeof CellSnapshot.Type;

const Results = Schema.HashMap(S.CellId, Schema.Array(ExecutionResult));
type Results = typeof Results.Type;

/**
 * A snapshot of one open document and the kernel activity associated with it.
 *
 * Use `cells` for the current editor order and look up each cell's ID in
 * `results`. A cell can move while it runs, so its index is only valid
 * for this snapshot.
 */
export const Model = Schema.Struct({
  /** The notebook URI as a string. Different windows can have the same notebook ID. */
  id: S.NotebookId,
  /** Cells in editor order, including unsaved edits. */
  cells: Schema.Array(CellSnapshot),
  /** Notebook-wide metadata from VS Code, including the marimo app configuration. */
  metadata: Metadata,
  /** The runtime most recently reported by the kernel, if one is available. */
  runtime: Schema.Option(S.Runtime),
  /** Widget models, values, and messages to replay when another editor opens. */
  widgets: WidgetState.State,
  /** Run receipts and their latest status, keyed by run ID. */
  runs: Schema.HashMap(S.RunId, S.Run),
  /** Execution, output, and console records grouped by execution ID. Output can arrive first. */
  recordsByExecution: Schema.HashMap(S.ExecutionId, ExecutionRecords),
  /** Execution IDs in the order their execution records first arrived for each cell. */
  executionsByCell: Schema.HashMap(S.CellId, Schema.Array(S.ExecutionId)),
  /** Maps a console entry ID to the execution that owns it, so a removal needs only the entry ID. */
  consoleOwners: Schema.HashMap(S.ItemId, S.ExecutionId),
  /** Results keyed by cell ID. A queued rerun can appear alongside the previous execution's output. */
  results: Results,
  /**
   * Completed results kept when the kernel exits or is replaced.
   *
   * These entries remain visible in `results` until the cell is removed or a
   * new execution finishes. A rerun skipped because another run superseded it
   * leaves the previous result in place.
   */
  retained: Results,
});
export type Model = typeof Model.Type;

const emptyKernelState: Omit<Model, "id" | "cells" | "metadata" | "retained"> =
  {
    runtime: Option.none(),
    widgets: WidgetState.empty,
    runs: HashMap.empty(),
    recordsByExecution: HashMap.empty(),
    executionsByCell: HashMap.empty(),
    consoleOwners: HashMap.empty(),
    results: HashMap.empty(),
  };

/** Reads the cells in editor order and reuses each unchanged cell's snapshot. */
function readCells(
  createId: () => CellId,
  document: vscode.NotebookDocument,
  previous: readonly CellSnapshot[] | undefined,
  pendingCellIds: Set<CellId>,
  reload?: number,
) {
  const opening = previous === undefined;
  previous ??= [];
  const sources = new Map(previous.map((source) => [source.cell, source]));
  const assigned = new Set<CellId>();
  const cells = document.getCells().map((cell) => {
    const source = sources.get(cell);
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    ) {
      return source;
    }

    // Reuse file IDs on open. A pasted cell can carry another cell's ID.
    const candidate = cell.metadata.id;
    let id: CellId;
    if (source) {
      id = source.id;
    } else if (candidate === "setup" || pendingCellIds.delete(candidate)) {
      id = S.CellId.make(candidate);
    } else if (opening && isCellId(candidate) && !assigned.has(candidate)) {
      id = candidate;
    } else {
      id = createId();
    }
    assigned.add(id);
    return {
      id,
      cell: Equal.byReferenceUnsafe(cell),
      code: cell.document.getText(),
      metadata: cell.metadata,
      version: cell.document.version,
    };
  });
  if (reload === undefined) {
    return cells;
  }

  const handles = new Set(cells.map((source) => source.cell));
  const removed = previous.filter((source) => !handles.has(source.cell));
  const added = cells.filter(
    (source) =>
      !sources.has(source.cell) && source.metadata.marimoLoadId === reload,
  );
  const identities = matchReloadedCells(removed, added);
  return cells.map((source) => {
    const id = identities.get(source.cell);
    return id === undefined ? source : { ...source, id };
  });
}

/** Maps replacement VS Code cells to their previous IDs after the serializer reloads a file. */
function matchReloadedCells(
  removed: readonly CellSnapshot[],
  added: readonly CellSnapshot[],
) {
  const replacements = new Map<vscode.NotebookCell, CellId>();
  const oldSetup = removed.find((s) => s.metadata.id === "setup");
  const newSetup = added.find((s) => s.metadata.id === "setup");
  if (oldSetup && newSetup) {
    replacements.set(newSetup.cell, oldSetup.id);
  }

  const before = removed.filter((s) => s.metadata.id !== "setup");
  const after = added.filter((s) => s.metadata.id !== "setup");
  const matches = matchCells(
    before.map((s) => s.code),
    after.map((s) => s.code),
  );
  matches.forEach((old, i) => {
    if (old !== undefined) {
      replacements.set(after[i].cell, before[old].id);
    }
  });
  return replacements;
}

/**
 * Returns whether a result can remain on screen after the kernel exits.
 *
 * A completed execution can supply the result unless another run superseded it.
 */
export function canRetainResult({ execution }: ExecutionResult) {
  const { state } = execution;
  return (
    state.status === "completed" &&
    !(state.outcome.kind === "skipped" && state.outcome.reason === "superseded")
  );
}

function collectRetainedResults(results: Results) {
  let kept: Results = HashMap.empty();
  for (const [cell, entries] of results) {
    const completed = entries.every(canRetainResult)
      ? entries
      : entries.filter(canRetainResult);
    if (completed.length) {
      kept = HashMap.set(kept, cell, completed);
    }
  }
  return kept;
}

function applyKernelEvent(
  model: Model,
  event: Kernel.Event,
  controllerId: string | undefined,
  publish: (event: WidgetEvent) => void,
): Model {
  function clearWidgets() {
    for (const removal of WidgetState.clear(model.widgets)) {
      publish(removal);
    }
    return WidgetState.empty;
  }

  const recordsForExecution = (id: ExecutionId): ExecutionRecords =>
    Option.getOrElse(HashMap.get(model.recordsByExecution, id), () => ({
      consoles: HashMap.empty(),
    }));

  // A queued rerun and its predecessor's output can both belong to the same cell.
  function resultsForCell(
    id: CellId | null | undefined,
    recordsByExecution: Model["recordsByExecution"],
    executionsByCell = model.executionsByCell,
  ): Pick<Model, "results" | "retained"> {
    const { results, retained } = model;
    if (id == null) {
      return { results, retained };
    }

    const active = Option.getOrElse(HashMap.get(executionsByCell, id), () => [])
      .map((execution) => HashMap.getUnsafe(recordsByExecution, execution))
      .filter(hasExecution);
    const saved = HashMap.get(retained, id);
    const keep = Option.isSome(saved) && !active.some(canRetainResult);
    let entries: readonly ExecutionResult[] = active;
    if (keep) {
      entries = active.length ? [...saved.value, ...active] : saved.value;
    }
    return {
      retained: keep ? retained : HashMap.remove(retained, id),
      results: entries.length
        ? HashMap.set(results, id, entries)
        : HashMap.remove(results, id),
    };
  }

  return Kernel.Event.$match(event, {
    Exited: () => {
      const saved = collectRetainedResults(model.results);
      return {
        ...model,
        ...emptyKernelState,
        widgets: clearWidgets(),
        retained: saved,
        results: saved,
      };
    },
    Widget: ({ widget }) => {
      publish(widget);
      return { ...model, widgets: WidgetState.apply(model.widgets, widget) };
    },
    Reset: () => ({
      ...model,
      ...emptyKernelState,
      widgets: clearWidgets(),
      results: model.retained,
    }),
    Runtime: ({ runtime }) => ({
      ...model,
      runtime: Option.some(runtime),
      widgets:
        runtime.state.status === "ended" ||
        Option.exists(model.runtime, (current) => current.id !== runtime.id)
          ? clearWidgets()
          : model.widgets,
    }),
    RuntimeRemoved: ({ id }) =>
      Option.exists(model.runtime, (runtime) => runtime.id === id)
        ? {
            ...model,
            runtime: Option.none<typeof S.Runtime.Type>(),
            widgets: clearWidgets(),
          }
        : model,
    Run: ({ run }) => ({
      ...model,
      runs: HashMap.set(model.runs, run.id, run),
    }),
    RunRemoved: ({ id }) => ({
      ...model,
      runs: HashMap.remove(model.runs, id),
    }),
    Execution: ({ execution }) => {
      const { cell_id, id } = execution;
      const group = recordsForExecution(id);
      const recordsByExecution = HashMap.set(model.recordsByExecution, id, {
        ...group,
        controllerId,
        execution,
      });
      const executionsByCell =
        cell_id && !group.execution
          ? HashMap.set(model.executionsByCell, cell_id, [
              ...Option.getOrElse(
                HashMap.get(model.executionsByCell, cell_id),
                () => [],
              ),
              id,
            ])
          : model.executionsByCell;
      return {
        ...model,
        recordsByExecution,
        executionsByCell,
        ...resultsForCell(cell_id, recordsByExecution, executionsByCell),
      };
    },
    ExecutionRemoved: ({ id }) => {
      const previous = HashMap.get(model.recordsByExecution, id);
      if (Option.isNone(previous)) {
        return model;
      }

      const group = previous.value;
      const cell = group.execution?.cell_id;
      let executionsByCell = model.executionsByCell;
      if (cell != null) {
        const remaining = HashMap.getUnsafe(executionsByCell, cell).filter(
          (executionId) => executionId !== id,
        );
        executionsByCell = remaining.length
          ? HashMap.set(executionsByCell, cell, remaining)
          : HashMap.remove(executionsByCell, cell);
      }
      const recordsByExecution = HashMap.remove(model.recordsByExecution, id);
      return {
        ...model,
        recordsByExecution,
        executionsByCell,
        consoleOwners: HashMap.removeMany(
          model.consoleOwners,
          HashMap.keys(group.consoles),
        ),
        ...resultsForCell(cell, recordsByExecution, executionsByCell),
      };
    },
    Output: ({ output }) => {
      const group = recordsForExecution(output.execution_id);
      const recordsByExecution = HashMap.set(
        model.recordsByExecution,
        output.execution_id,
        {
          ...group,
          output,
        },
      );
      return {
        ...model,
        recordsByExecution,
        ...resultsForCell(group.execution?.cell_id, recordsByExecution),
      };
    },
    Console: ({ console: entry }) => {
      const group = recordsForExecution(entry.execution_id);
      const recordsByExecution = HashMap.set(
        model.recordsByExecution,
        entry.execution_id,
        {
          ...group,
          consoles: HashMap.set(group.consoles, entry.id, entry),
        },
      );
      return {
        ...model,
        recordsByExecution,
        consoleOwners: HashMap.set(
          model.consoleOwners,
          entry.id,
          entry.execution_id,
        ),
        ...resultsForCell(group.execution?.cell_id, recordsByExecution),
      };
    },
    ConsoleRemoved: ({ id }) => {
      const owner = HashMap.get(model.consoleOwners, id);
      if (Option.isNone(owner)) {
        return model;
      }

      const group = recordsForExecution(owner.value);
      const recordsByExecution = HashMap.set(
        model.recordsByExecution,
        owner.value,
        {
          ...group,
          consoles: HashMap.remove(group.consoles, id),
        },
      );
      return {
        ...model,
        recordsByExecution,
        consoleOwners: HashMap.remove(model.consoleOwners, id),
        ...resultsForCell(group.execution?.cell_id, recordsByExecution),
      };
    },
  });
}

/** Tracks editor changes and kernel events in the same observable model. */
const makeNotebookState = Effect.fnUntraced(function* (
  doc: vscode.NotebookDocument,
  notebookId: typeof S.NotebookId.Type,
) {
  const cellIds = yield* CellIds;
  const { workspace } = yield* VsCode.Service;
  const pendingCellIds = new Set<CellId>();

  const state = yield* SubscriptionRef.make(
    Model.make({
      ...emptyKernelState,
      retained: emptyKernelState.results,
      id: notebookId,
      cells: readCells(cellIds.create, doc, undefined, pendingCellIds),
      metadata: doc.metadata,
    }),
  );

  function commit(transition: (model: Model) => Model) {
    return SubscriptionRef.updateSome(state, (model) => {
      const next = transition(model);
      return next === model ? Option.none() : Option.some(next);
    });
  }

  let editorVersion = doc.version;
  let loadId: unknown = doc.metadata.marimoLoadId;
  const refreshFromEditor = commit((model) => {
    const nextLoad: unknown = doc.metadata.marimoLoadId;
    const reload =
      typeof nextLoad === "number" && nextLoad !== loadId
        ? nextLoad
        : undefined;
    if (doc.version === editorVersion && reload === undefined) {
      return model;
    }

    editorVersion = doc.version;
    loadId = nextLoad;
    const cells = readCells(
      cellIds.create,
      doc,
      model.cells,
      pendingCellIds,
      reload,
    );
    const ids = new Set(cells.map((cell) => cell.id));
    const removed = model.cells
      .filter((cell) => !ids.has(cell.id))
      .map((cell) => cell.id);
    return {
      ...model,
      cells,
      metadata: doc.metadata,
      results: HashMap.removeMany(model.results, removed),
      retained: HashMap.removeMany(model.retained, removed),
    };
  });
  const insertKernelCells = Effect.fnUntraced(
    function* ({ order, created }: Kernel.CodeModeChange) {
      yield* refreshFromEditor;
      const existing = SubscriptionRef.getUnsafe(state).cells;
      const positions = new Map(existing.map((source, i) => [source.id, i]));
      // Walk backward so each new cell is inserted before the next cell still in the editor.
      let index = existing.length;
      const groups = new Map<number, Workspace.CodeCell[]>();
      const added = new Set<CellId>();
      for (let i = order.length - 1; i >= 0; --i) {
        const id = order[i];
        const cell = created.get(id);
        if (!cell || positions.has(id)) {
          index = positions.get(id) ?? index;
          continue;
        }
        const group = groups.get(index) ?? [];
        group.push({
          value: cell.code,
          languageId: LanguageId.Python,
          metadata: { id, name: cell.name, config: cell.config },
        });
        groups.set(index, group);
        added.add(id);
      }
      if (!groups.size) {
        return;
      }

      const insertions = Array.from(groups, ([index, cells]) => ({
        index,
        cells: cells.reverse(),
      }));

      // VS Code may report the inserted cells before the edit promise resolves.
      for (const id of added) {
        pendingCellIds.add(id);
      }

      yield* workspace.insertNotebookCells(doc, insertions).pipe(
        Effect.flatMap((applied) =>
          applied
            ? refreshFromEditor
            : Effect.logWarning(
                "VS Code could not insert the cells created by marimo.",
              ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            for (const id of added) {
              pendingCellIds.delete(id);
            }
          }),
        ),
      );
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not apply a host notebook edit", error.message),
    ),
  );

  // Widget events are published inside `commit`, so a subscriber that reads the
  // snapshot under the same lock never misses or repeats an event.
  const widgetEvents = yield* PubSub.unbounded<{
    event: WidgetEvent;
    sender?: vscode.NotebookEditor;
  }>();

  function publish(event: WidgetEvent, sender?: vscode.NotebookEditor) {
    PubSub.publishUnsafe(widgetEvents, { event, sender });
  }

  const watchWidgets = (editor: vscode.NotebookEditor) =>
    state.semaphore.withPermit(
      Effect.gen(function* () {
        const live = yield* PubSub.subscribe(widgetEvents);
        const { widgets } = SubscriptionRef.getUnsafe(state);
        return Stream.concat(
          Stream.fromIterable(WidgetState.snapshot(widgets)),
          Stream.fromSubscription(live).pipe(
            Stream.filter(({ sender }) => sender !== editor),
            Stream.map(({ event }) => event),
          ),
        );
      }),
    );

  // The kernel does not echo an edit back to the editor that made it, so the
  // other editors learn about it here. Call this before sending the edit, so
  // they see it before any kernel update it causes.
  const receiveEditorEdits = (
    sender: vscode.NotebookEditor,
    events: readonly WidgetEvent[],
  ) =>
    commit((model) => ({
      ...model,
      widgets: events.reduce((widgets, event) => {
        publish(event, sender);
        return WidgetState.apply(widgets, event);
      }, model.widgets),
    }));

  const receiveKernelEvents = (
    batch: readonly Kernel.Event[],
    controllerId?: string,
  ) =>
    commit((model) =>
      batch.reduce(
        (next, event) => applyKernelEvent(next, event, controllerId, publish),
        model,
      ),
    );

  // Sync the whole document so the kernel sees edits to dependencies outside the selection.
  const prepareRun = Effect.fnUntraced(function* (
    cells: readonly vscode.NotebookCell[],
  ) {
    yield* refreshFromEditor;
    const sources = (yield* SubscriptionRef.get(state)).cells;
    const targets: CellId[] = [];
    for (const cell of cells) {
      const source = sources[cell.index];
      if (source?.cell !== cell) {
        return yield* new Kernel.Error({
          message: "A requested cell is no longer in this notebook.",
        });
      }
      targets.push(source.id);
    }

    const declaration = yield* decodeCells(
      sources.map(({ id, code, metadata }) => ({
        ...metadata,
        id,
        code: code.replaceAll("\r\n", "\n"),
      })),
    ).pipe(Effect.mapError(Kernel.asError));
    return { cells: declaration, targets, sources };
  });

  const changes = SubscriptionRef.changes(state);

  const follow = Effect.fnUntraced(function* (
    receipt: typeof S.Run.Type,
    sources: Model["cells"],
    ended: Effect.Effect<void>,
  ) {
    // The receipt and the event stream can arrive in either order. Keep
    // any newer state that the stream has already reported.
    yield* commit((model) => {
      if (HashMap.has(model.runs, receipt.id)) {
        return model;
      }
      return { ...model, runs: HashMap.set(model.runs, receipt.id, receipt) };
    });

    const interrupted = Effect.andThen(
      ended,
      Effect.failSync(
        () =>
          new Kernel.Error({
            message:
              "The kernel stopped or was interrupted before the run finished.",
          }),
      ),
    );

    const updates = changes.pipe(
      Stream.mapEffect((model) => {
        const run = HashMap.get(model.runs, receipt.id);
        if (Option.isNone(run)) {
          return Effect.fail(
            new Kernel.Error({ message: "This run is no longer available." }),
          );
        }

        const executions: ExecutionResult[] = [];
        for (const entry of HashMap.values(model.recordsByExecution)) {
          if (hasExecution(entry) && entry.execution.run_id === receipt.id) {
            executions.push(entry);
          }
        }

        return Effect.succeed({ state: run.value.state, executions });
      }),
      Stream.changes,
      Stream.takeUntil((snapshot) => snapshot.state.status === "completed"),
      Stream.interruptWhen(interrupted),
    );

    return { receipt, sources, changes: updates } satisfies Run;
  });

  return {
    current: SubscriptionRef.get(state),
    changes,
    refreshFromEditor,
    prepareRun,
    follow,
    receiveEditorEdits,
    watchWidgets,
    releaseKernel: receiveKernelEvents([Kernel.Event.Exited()]),
    receiveKernelEvents,
    insertKernelCells,
  };
});

/** Selects the Python executable and controller to use when starting or reusing a kernel. */
export interface RunTarget {
  /** Path to the Python interpreter that launches the kernel. */
  readonly pythonExecutable: string;
  /** Identifies the VS Code controller that displays the results. Omit for runs without a controller. */
  readonly controllerId?: string;
}

/** A run accepted by the notebook kernel. */
export interface Run {
  readonly receipt: typeof S.Run.Type;
  /** The editor contents synchronized for this run. */
  readonly sources: Model["cells"];
  /**
   * Streams the current snapshot and subsequent changes until the run completes.
   *
   * Python exceptions and cancellation of an individual run appear in its outcome.
   * The stream fails if the runtime is interrupted, replaced, or stopped, or if
   * the host no longer retains the run.
   */
  readonly changes: RunChanges;
}

/**
 * Submits work to the same Python process throughout a `withRuntime` callback.
 *
 * Both operations sync unsaved edits and return when the host accepts the run.
 * Subscribe to `run.changes` to follow the run and inspect its executions.
 */
export interface Runtime {
  /** Submits code without adding a cell or displaying its output in the notebook. */
  readonly execute: (code: string) => Effect.Effect<Run, Kernel.Error>;
  /** Submits the selected cells, optionally checking a precondition just before submission. */
  readonly run: (
    cells: readonly vscode.NotebookCell[],
    isCurrent?: () => boolean,
  ) => Effect.Effect<Run, Kernel.Error>;
}

interface Connection {
  readonly kernel: Kernel.Connection;
  readonly scope: Scope.Closeable;
  readonly target: RunTarget;
}

type ConnectionState = Data.TaggedEnum<{
  Empty: {};
  Live: { connection: Connection };
  /** The kernel has exited, but the notebook still owns its scope. */
  Exited: { connection: Connection };
}>;
const ConnectionState = Data.taggedEnum<ConnectionState>();

/**
 * Creates a notebook session in the caller's scope.
 *
 * The session starts with the current editor contents. Call `refreshFromEditor`
 * after a document change. Each subscriber to `changes` receives the current
 * model and subsequent updates. The first run opens the kernel connection.
 * Closing the scope releases the connection and ends the stream.
 */
export const make = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
) {
  const scope = yield* Effect.scope;
  const kernels = yield* Kernel.Service;
  const closed = yield* Deferred.make<void>();

  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));

  const connectionState = yield* Ref.make<ConnectionState>(
    ConnectionState.Empty(),
  );
  const notebookId = S.NotebookId.make(document.uri.toString());
  const state = yield* makeNotebookState(document, notebookId);
  const lock = yield* Semaphore.make(1);

  /** Serializes kernel operations and interrupts queued or running work when the notebook closes. */
  const whileOpen = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(
      lock.withPermit(effect),
      Deferred.await(closed).pipe(Effect.andThen(Effect.interrupt)),
    );

  const disconnect = Effect.gen(function* () {
    const previous = yield* Ref.getAndSet(
      connectionState,
      ConnectionState.Empty(),
    );
    if (previous._tag === "Empty") {
      return;
    }
    yield* state.releaseKernel;
    yield* Scope.close(previous.connection.scope, Exit.void);
  });

  const openConnection = Effect.fnUntraced(function* (
    child: Scope.Closeable,
    target: RunTarget,
  ) {
    const kernel = yield* kernels
      .open({
        notebookId,
        pythonExecutable: target.pythonExecutable,
        notebookPath: document.uri.fsPath,
      })
      .pipe(Scope.provide(child));

    // Keep the current kernel if launching its replacement fails.
    yield* disconnect;

    const connection: Connection = { kernel, scope: child, target };
    const live = ConnectionState.Live({ connection });
    yield* Ref.set(connectionState, live);

    yield* kernel.events.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (batch) {
          const previous = yield* Ref.getAndUpdate(
            connectionState,
            (current) =>
              current === live && batch.some(Kernel.Event.$is("Exited"))
                ? ConnectionState.Exited({ connection })
                : current,
          );
          if (previous === live) {
            yield* state.receiveKernelEvents(batch, target.controllerId);
          }
        }),
      ),
      Effect.forkIn(child),
    );
    yield* kernel.codeModeChanges.pipe(
      Stream.runForEach((change) =>
        lock.withPermit(state.insertKernelCells(change)),
      ),
      Effect.forkIn(child),
    );
    return kernel;
  });

  const connect = Effect.fnUntraced(function* (target: RunTarget) {
    const current = yield* Ref.get(connectionState);
    if (
      current._tag === "Live" &&
      current.connection.target.pythonExecutable === target.pythonExecutable &&
      current.connection.target.controllerId === target.controllerId
    ) {
      return current.connection.kernel;
    }

    const child = yield* Scope.fork(scope);
    return yield* openConnection(child, target).pipe(
      Effect.onError(
        Effect.fnUntraced(function* (cause) {
          const owned = yield* Ref.get(connectionState);
          if (owned._tag !== "Empty" && owned.connection.scope === child) {
            yield* disconnect;
          } else {
            yield* Scope.close(child, Exit.failCause(cause));
          }
        }),
      ),
    );
  });

  const withRuntime = Effect.fn("Notebook.withRuntime")(function* <A, E, R>(
    target: RunTarget,
    use: (notebook: Runtime) => Effect.Effect<A, E, R>,
  ) {
    // Only startup and submission need the lock. The callback can wait for
    // output or user input while the notebook handles interrupts and restarts.
    const runtime = yield* connect(target).pipe(
      Effect.flatMap((connection) => connection.start),
      whileOpen,
    );

    const run = Effect.fn("Notebook.run")(function* (
      cells: readonly vscode.NotebookCell[],
      isCurrent?: () => boolean,
    ) {
      const declaration = yield* state.prepareRun(cells);
      const receipt = yield* runtime.submit(
        declaration.cells,
        { targets: declaration.targets },
        isCurrent,
      );

      return yield* state.follow(receipt, declaration.sources, runtime.ended);
    }, whileOpen);

    const execute = Effect.fn("Notebook.execute")(function* (code: string) {
      const declaration = yield* state.prepareRun([]);
      const receipt = yield* runtime.submit(declaration.cells, { code });

      return yield* state.follow(receipt, declaration.sources, runtime.ended);
    }, whileOpen);

    return yield* use({ run, execute }).pipe(
      Effect.raceFirst(runtime.ended.pipe(Effect.andThen(Effect.interrupt))),
      Effect.scoped,
    );
  });

  const withKernel = Effect.fnUntraced(function* (
    fn: (kernel: Kernel.Connection) => Effect.Effect<void, Kernel.Error>,
  ) {
    const current = yield* Ref.get(connectionState);
    if (current._tag !== "Empty") {
      yield* fn(current.connection.kernel);
    }
  }, whileOpen);

  const cancel = Effect.fnUntraced(function* (run: typeof S.Run.Type) {
    const current = yield* Ref.get(connectionState);
    if (
      current._tag !== "Live" ||
      notebookId !== run.notebook_id ||
      !Option.exists(
        (yield* state.current).runtime,
        ({ id }) => id === run.runtime_id,
      )
    ) {
      return yield* Effect.fail(
        new Kernel.Error({
          message:
            "This run does not belong to the notebook's current runtime.",
        }),
      );
    }

    return yield* current.connection.kernel.cancel(run.id);
  }, whileOpen);

  const changes = state.changes.pipe(
    Stream.interruptWhen(Deferred.await(closed)),
  );
  const widgetClient = Effect.gen(function* () {
    const current = yield* Ref.get(connectionState);
    if (current._tag === "Live") {
      return current.connection.kernel.widgetClient;
    }

    return yield* new Kernel.Error({
      message: "This notebook has no connected kernel.",
    });
  });

  return {
    withRuntime,
    cancel,
    interrupt: withKernel((kernel) => kernel.interrupt),
    restart: withKernel((kernel) => kernel.restart),
    stop: withKernel((kernel) => kernel.stop),
    /** Binds the editor once so its own edits are excluded from its live stream. */
    widgets: (editor: vscode.NotebookEditor): Widgets => ({
      setUIElementValues: Effect.fnUntraced(function* (payload) {
        const client = yield* widgetClient;

        yield* state.receiveEditorEdits(
          editor,
          payload.objectIds.map((elementId, i) => ({
            _tag: "ElementValueChanged",
            elementId,
            value: payload.values[i],
          })),
        );

        yield* client.setUIElementValues(payload);
      }, Effect.mapError(Kernel.asError)),
      sendModelValue: Effect.fnUntraced(function* (payload) {
        const client = yield* widgetClient;
        if (payload.message.method === "update") {
          // Only the kernel can supply executable widget code and styles.
          const { _esm, _css, ...traits } = payload.message.state;

          const buffers = [];
          const bufferPaths = [];
          for (const [i, path] of payload.message.bufferPaths.entries()) {
            if (path[0] === "_esm" || path[0] === "_css") {
              continue;
            }
            bufferPaths.push(path);
            buffers.push(payload.buffers[i]);
          }

          yield* state.receiveEditorEdits(editor, [
            {
              _tag: "ModelUpdated",
              modelId: payload.modelId,
              state: traits,
              bufferPaths,
              buffers,
            },
          ]);
        }

        yield* client.sendModelValue(payload);
      }, Effect.mapError(Kernel.asError)),
      invokeFunction: Effect.fnUntraced(function* (payload) {
        const client = yield* widgetClient;
        yield* client.invokeFunction(payload);
      }, Effect.mapError(Kernel.asError)),
      subscribe: state
        .watchWidgets(editor)
        .pipe(Effect.map(Stream.interruptWhen(Deferred.await(closed)))),
    }),
    changes,
    refreshFromEditor: state.refreshFromEditor,
  };
});
