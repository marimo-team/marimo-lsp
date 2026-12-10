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
  Deferred,
  Exit,
  Scope,
  Semaphore,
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

import { VscodeNotebookCellSchema } from "../../commands/Invocation.ts";
import * as Kernel from "../../host/notebook/Kernel.ts";
import { LocalCell } from "./planCellEdit.ts";

type CellId = typeof S.CellId.Type;
type ExecutionId = typeof S.ExecutionId.Type;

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

const ExecutionRecords = Schema.Struct({
  execution: Schema.Option(S.Execution),
  output: Schema.Option(S.Output),
  consoles: Schema.HashMap(S.ItemId, S.Console),
});
type ExecutionRecords = typeof ExecutionRecords.Type;

function hasExecution(
  records: ExecutionRecords,
): records is ExecutionRecords & {
  readonly execution: Option.Some<typeof S.Execution.Type>;
} {
  return Option.isSome(records.execution);
}

const CellResult = ExecutionRecords.pipe(Schema.refine(hasExecution));
/** An execution for a cell, together with any output and console entries received so far. */
export type CellResult = typeof CellResult.Type;

const decodeCells = Schema.decodeUnknownEffect(Schema.Array(LocalCell));
const Metadata = Schema.Record(Schema.String, Schema.Unknown);
const CellSnapshot = Schema.Struct({
  id: S.CellId,
  /** The live VS Code cell. Read `code` for the text captured in this snapshot. */
  cell: VscodeNotebookCellSchema,
  code: Schema.String,
  metadata: Metadata,
  /** The text document version when the source was read. */
  version: Schema.Number,
});
type CellSnapshot = typeof CellSnapshot.Type;

const Results = Schema.HashMap(S.CellId, Schema.Array(CellResult));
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
});
export type Model = typeof Model.Type;

const emptyKernelState: Omit<Model, "id" | "cells" | "metadata"> = {
  runtime: Option.none(),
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
  previous: readonly CellSnapshot[],
  opening = false,
) {
  const sources = new Map(previous.map((source) => [source.cell, source]));
  const assigned = new Set<CellId>();
  return document.getCells().map((cell) => {
    const source = sources.get(cell);
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    )
      return source;
    // On open, reuse IDs from the file. Pasted cells can carry another cell's metadata.
    const initial =
      opening && isCellId(cell.metadata.id) ? cell.metadata.id : undefined;
    const id =
      source?.id ??
      (cell.metadata.id === "setup"
        ? S.CellId.make("setup")
        : initial && !assigned.has(initial)
          ? initial
          : createId());
    assigned.add(id);
    return {
      id,
      cell: Equal.byReferenceUnsafe(cell),
      code: cell.document.getText(),
      metadata: cell.metadata,
      version: cell.document.version,
    };
  });
}

function executionCellId(group: ExecutionRecords) {
  return Option.flatMapNullishOr(group.execution, ({ cell_id }) => cell_id);
}

function clearKernel(model: Model): Model {
  return { ...model, ...emptyKernelState };
}

function applyKernelEvent(model: Model, event: Kernel.Event): Model {
  const recordsForExecution = (id: ExecutionId): ExecutionRecords =>
    Option.getOrElse(HashMap.get(model.recordsByExecution, id), () => ({
      execution: Option.none(),
      output: Option.none(),
      consoles: HashMap.empty(),
    }));

  // A queued rerun and its predecessor's output can both belong to the same cell.
  function resultsForCell(
    cell: Option.Option<CellId>,
    recordsByExecution: Model["recordsByExecution"],
    executionsByCell = model.executionsByCell,
  ): Pick<Model, "results"> {
    const { results } = model;
    if (Option.isNone(cell)) return { results };
    const id = cell.value;
    const entries = Option.getOrElse(
      HashMap.get(executionsByCell, id),
      () => [],
    )
      .map((execution) => HashMap.getUnsafe(recordsByExecution, execution))
      .filter(hasExecution);
    return {
      results: entries.length
        ? HashMap.set(results, id, entries)
        : HashMap.remove(results, id),
    };
  }

  return Kernel.Event.$match(event, {
    Exited: () => clearKernel(model),
    Reset: () => clearKernel(model),
    Runtime: ({ runtime }) => ({
      ...model,
      runtime: Option.some(runtime),
    }),
    RuntimeRemoved: ({ id }) =>
      Option.exists(model.runtime, (runtime) => runtime.id === id)
        ? { ...model, runtime: Option.none<typeof S.Runtime.Type>() }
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
        execution: Option.some(execution),
      });
      const executionsByCell =
        cell_id && Option.isNone(group.execution)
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
        ...resultsForCell(
          Option.fromNullishOr(cell_id),
          recordsByExecution,
          executionsByCell,
        ),
      };
    },
    ExecutionRemoved: ({ id }) => {
      const previous = HashMap.get(model.recordsByExecution, id);
      if (Option.isNone(previous)) return model;
      const group = previous.value;
      const cell = executionCellId(group);
      let executionsByCell = model.executionsByCell;
      if (Option.isSome(cell)) {
        const remaining = HashMap.getUnsafe(
          executionsByCell,
          cell.value,
        ).filter((executionId) => executionId !== id);
        executionsByCell = remaining.length
          ? HashMap.set(executionsByCell, cell.value, remaining)
          : HashMap.remove(executionsByCell, cell.value);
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
          output: Option.some(output),
        },
      );
      return {
        ...model,
        recordsByExecution,
        ...resultsForCell(executionCellId(group), recordsByExecution),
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
        ...resultsForCell(executionCellId(group), recordsByExecution),
      };
    },
    ConsoleRemoved: ({ id }) => {
      const owner = HashMap.get(model.consoleOwners, id);
      if (Option.isNone(owner)) return model;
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
        ...resultsForCell(executionCellId(group), recordsByExecution),
      };
    },
  });
}

/** Tracks editor changes and kernel events in the same observable model. */
const makeNotebookState = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  notebookId: typeof S.NotebookId.Type,
) {
  const { create } = yield* CellIds;
  const state = yield* SubscriptionRef.make(
    Model.make({
      ...emptyKernelState,
      id: notebookId,
      cells: readCells(create, document, [], true),
      metadata: document.metadata,
    }),
  );

  function commit(transition: (model: Model) => Model) {
    return SubscriptionRef.updateSome(state, (model) => {
      const next = transition(model);
      return next === model ? Option.none() : Option.some(next);
    });
  }
  let editorVersion = document.version;
  const refreshFromEditor = commit((model) => {
    if (document.version === editorVersion) return model;
    editorVersion = document.version;
    const cells = readCells(create, document, model.cells);
    const ids = new Set(cells.map((cell) => cell.id));
    const removed = model.cells
      .filter((cell) => !ids.has(cell.id))
      .map((cell) => cell.id);
    return {
      ...model,
      cells,
      metadata: document.metadata,
      results: HashMap.removeMany(model.results, removed),
    };
  });

  const releaseKernel = commit(clearKernel);
  // Publish the whole batch so a subscriber sees a complete replay.
  const receiveKernelEvents = (batch: readonly Kernel.Event[]) =>
    commit((model) => batch.reduce(applyKernelEvent, model));
  // Sync the whole document so the kernel sees edits to dependencies outside the selection.
  const prepareRun = Effect.fnUntraced(function* (
    cells: readonly vscode.NotebookCell[],
  ) {
    yield* refreshFromEditor;
    const sources = (yield* SubscriptionRef.get(state)).cells;
    const targets: CellId[] = [];
    for (const cell of cells) {
      const source = sources[cell.index];
      if (source?.cell !== cell)
        return yield* Effect.fail(
          new Kernel.Error({
            message: "A requested cell is no longer in this notebook.",
          }),
        );
      targets.push(source.id);
    }
    const declaration = yield* decodeCells(
      sources.map(({ id, code, metadata }) => ({
        ...metadata,
        id,
        code: code.replaceAll("\r\n", "\n"),
      })),
    ).pipe(Effect.mapError(Kernel.asError));
    return { cells: declaration, targets };
  });
  return {
    current: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    refreshFromEditor,
    prepareRun,
    releaseKernel,
    receiveKernelEvents,
  };
});

/** Identifies the Python environment and optional VS Code controller for a run. */
export interface RunTarget {
  readonly pythonExecutable: string;
  /** A run from a different controller opens a new connection, even with the same executable. */
  readonly controllerId?: string;
}

interface Connection {
  readonly kernel: Kernel.Interface;
  readonly scope: Scope.Closeable;
  readonly target: RunTarget;
  exited: boolean;
}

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
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof Kernel.make>>>();
  const closed = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
  let current: Connection | undefined;
  const notebookId = S.NotebookId.make(document.uri.toString());
  const state = yield* makeNotebookState(document, notebookId);
  const lock = yield* Semaphore.make(1);
  const whileOpen = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(
      lock.withPermit(effect),
      Deferred.await(closed).pipe(Effect.andThen(Effect.interrupt)),
    );

  const disconnect = Effect.fnUntraced(function* (connection: Connection) {
    current = undefined;
    yield* state.releaseKernel;
    yield* Scope.close(connection.scope, Exit.void);
  });
  const connect = Effect.fnUntraced(function* (target: RunTarget) {
    if (
      current &&
      !current.exited &&
      current.target.pythonExecutable === target.pythonExecutable &&
      current.target.controllerId === target.controllerId
    )
      return current.kernel;
    const child = yield* Scope.fork(scope);
    const kernel = yield* Kernel.make({
      notebookId,
      pythonExecutable: target.pythonExecutable,
      notebookPath: document.uri.fsPath,
    }).pipe(
      Scope.provide(child),
      Effect.provideContext(context),
      Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
    );
    const connection: Connection = {
      kernel,
      scope: child,
      target,
      exited: false,
    };
    // Keep the current kernel if launching its replacement fails.
    if (current) yield* disconnect(current);
    current = connection;
    yield* kernel.events.pipe(
      Stream.runForEach((batch) => {
        if (current !== connection) return Effect.void;
        if (batch.some(Kernel.Event.$is("Exited"))) connection.exited = true;
        return state.receiveKernelEvents(batch);
      }),
      Effect.forkIn(child),
    );
    return kernel;
  });
  const run = Effect.fnUntraced(function* (
    cells: readonly vscode.NotebookCell[],
    target: RunTarget,
  ) {
    const kernel = yield* connect(target);
    const declaration = yield* state.prepareRun(cells);
    return yield* kernel.run(declaration.cells, declaration.targets);
  }, whileOpen);
  const withKernel = Effect.fnUntraced(function* (
    f: (kernel: Kernel.Interface) => Effect.Effect<void, Kernel.Error>,
  ) {
    if (current) yield* f(current.kernel);
  }, whileOpen);
  const cancel = Effect.fnUntraced(function* (run: typeof S.Run.Type) {
    if (
      !current ||
      notebookId !== run.notebook_id ||
      !Option.exists(
        (yield* state.current).runtime,
        ({ id }) => id === run.runtime_id,
      )
    )
      return yield* Effect.fail(
        new Kernel.Error({
          message:
            "This run does not belong to the notebook's current runtime.",
        }),
      );
    return yield* current.kernel.cancel(run.id);
  }, whileOpen);
  const changes = state.changes.pipe(
    Stream.interruptWhen(Deferred.await(closed)),
  );
  return {
    run,
    cancel,
    interrupt: withKernel((kernel) => kernel.interrupt),
    restart: withKernel((kernel) => kernel.restart),
    stop: withKernel((kernel) => kernel.stop),
    changes,
    refreshFromEditor: state.refreshFromEditor,
  };
});
