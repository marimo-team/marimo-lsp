/**
 * Associates kernel execution records with cells in one open VS Code notebook.
 *
 * @module
 *
 * VS Code supplies each cell's identity. Kernel records can arrive out of
 * order, so the model holds an output until its execution identifies the cell.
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

/** Mints the protocol ID used by the editor and its kernel for a new cell. */
export const CellIds = Context.Reference<{ readonly create: () => CellId }>(
  "@marimo/Notebook/CellIds",
  {
    defaultValue: () => ({
      create: () => S.CellId.make(SecureRandom.uuidV4Unsafe()),
    }),
  },
);

const Items = Schema.Struct({
  execution: Schema.Option(S.Execution),
  output: Schema.Option(S.Output),
  consoles: Schema.HashMap(S.ItemId, S.Console),
});
type Items = typeof Items.Type;

function hasExecution(items: Items): items is Items & {
  readonly execution: Option.Some<typeof S.Execution.Type>;
} {
  return Option.isSome(items.execution);
}

const ExecutionItems = Items.pipe(Schema.refine(hasExecution));
export type ExecutionItems = typeof ExecutionItems.Type;

const decodeCells = Schema.decodeUnknownEffect(Schema.Array(LocalCell));
const Metadata = Schema.Record(Schema.String, Schema.Unknown);
const Source = Schema.Struct({
  id: S.CellId,
  cell: VscodeNotebookCellSchema,
  code: Schema.String,
  metadata: Metadata,
  version: Schema.Number,
});
type Source = typeof Source.Type;

const Results = Schema.HashMap(S.CellId, Schema.Array(ExecutionItems));
type Results = typeof Results.Type;

export const Model = Schema.Struct({
  id: S.NotebookId,
  cells: Schema.Array(Source),
  metadata: Metadata,
  runtime: Schema.Option(S.Runtime),
  runs: Schema.HashMap(S.RunId, S.Run),
  items: Schema.HashMap(S.ExecutionId, Items),
  executionsByCell: Schema.HashMap(S.CellId, Schema.Array(S.ExecutionId)),
  consoleOwners: Schema.HashMap(S.ItemId, S.ExecutionId),
  results: Results,
});
export type Model = typeof Model.Type;

const empty: Omit<Model, "id" | "cells" | "metadata"> = {
  runtime: Option.none(),
  runs: HashMap.empty(),
  items: HashMap.empty(),
  executionsByCell: HashMap.empty(),
  consoleOwners: HashMap.empty(),
  results: HashMap.empty(),
};
/** Reuse the source text of unchanged cells on an edit or reorder. */
function readCells(
  createId: () => CellId,
  document: vscode.NotebookDocument,
  previous: readonly Source[],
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

function executionCell(group: Items) {
  return Option.flatMapNullishOr(group.execution, ({ cell_id }) => cell_id);
}

function clearKernel(model: Model): Model {
  return { ...model, ...empty };
}

function applyKernelEvent(model: Model, event: Kernel.Event): Model {
  const itemsFor = (id: ExecutionId): Items =>
    Option.getOrElse(HashMap.get(model.items, id), () => ({
      execution: Option.none(),
      output: Option.none(),
      consoles: HashMap.empty(),
    }));

  // A queued rerun and its predecessor's output can both belong to the same cell.
  function resultsForCell(
    cell: Option.Option<CellId>,
    items: Model["items"],
    executionsByCell = model.executionsByCell,
  ): Pick<Model, "results"> {
    const { results } = model;
    if (Option.isNone(cell)) return { results };
    const id = cell.value;
    const entries = Option.getOrElse(
      HashMap.get(executionsByCell, id),
      () => [],
    )
      .map((execution) => HashMap.getUnsafe(items, execution))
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
      const group = itemsFor(id);
      const items = HashMap.set(model.items, id, {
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
        items,
        executionsByCell,
        ...resultsForCell(
          Option.fromNullishOr(cell_id),
          items,
          executionsByCell,
        ),
      };
    },
    ExecutionRemoved: ({ id }) => {
      const previous = HashMap.get(model.items, id);
      if (Option.isNone(previous)) return model;
      const group = previous.value;
      const cell = executionCell(group);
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
      const items = HashMap.remove(model.items, id);
      return {
        ...model,
        items,
        executionsByCell,
        consoleOwners: HashMap.removeMany(
          model.consoleOwners,
          HashMap.keys(group.consoles),
        ),
        ...resultsForCell(cell, items, executionsByCell),
      };
    },
    Output: ({ output }) => {
      const group = itemsFor(output.execution_id);
      const items = HashMap.set(model.items, output.execution_id, {
        ...group,
        output: Option.some(output),
      });
      return {
        ...model,
        items,
        ...resultsForCell(executionCell(group), items),
      };
    },
    Console: ({ console: entry }) => {
      const group = itemsFor(entry.execution_id);
      const items = HashMap.set(model.items, entry.execution_id, {
        ...group,
        consoles: HashMap.set(group.consoles, entry.id, entry),
      });
      return {
        ...model,
        items,
        consoleOwners: HashMap.set(
          model.consoleOwners,
          entry.id,
          entry.execution_id,
        ),
        ...resultsForCell(executionCell(group), items),
      };
    },
    ConsoleRemoved: ({ id }) => {
      const owner = HashMap.get(model.consoleOwners, id);
      if (Option.isNone(owner)) return model;
      const group = itemsFor(owner.value);
      const items = HashMap.set(model.items, owner.value, {
        ...group,
        consoles: HashMap.remove(group.consoles, id),
      });
      return {
        ...model,
        items,
        consoleOwners: HashMap.remove(model.consoleOwners, id),
        ...resultsForCell(executionCell(group), items),
      };
    },
  });
}

/** Bind one editor document to its kernel records and publish confirmed model changes. */
const bind = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  notebookId: typeof S.NotebookId.Type,
) {
  const { create } = yield* CellIds;
  const state = yield* SubscriptionRef.make(
    Model.make({
      ...empty,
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
  const readDocument = commit((model) => {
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
  // A replay becomes visible to subscribers as one confirmed model.
  const receiveKernelEvents = (batch: readonly Kernel.Event[]) =>
    commit((model) => batch.reduce(applyKernelEvent, model));
  const prepareRun = Effect.fnUntraced(function* (
    cells: readonly vscode.NotebookCell[],
  ) {
    yield* readDocument;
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
    readDocument,
    prepareRun,
    releaseKernel,
    receiveKernelEvents,
  };
});

export interface Target {
  readonly pythonExecutable: string;
  readonly controllerId?: string;
}

interface Connection {
  readonly kernel: Kernel.Interface;
  readonly scope: Scope.Closeable;
  readonly target: Target;
  exited: boolean;
}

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
  const state = yield* bind(document, notebookId);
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
  const connect = Effect.fnUntraced(function* (target: Target) {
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
    target: Target,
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
    readDocument: state.readDocument,
  };
});
