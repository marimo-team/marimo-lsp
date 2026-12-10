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
  Data,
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
import type * as vscode from "vscode";

import { VscodeNotebookCellSchema } from "../../commands/Invocation.ts";
import * as Launcher from "../../host/Launcher.ts";
import * as Kernel from "../../host/notebook/Kernel.ts";
import { LocalCell, matchCells } from "./planCellEdit.ts";

type CellId = typeof S.CellId.Type;
type ExecutionId = typeof S.ExecutionId.Type;

class DocumentError extends Data.TaggedError("Notebook.DocumentError")<{
  readonly message: string;
}> {}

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

type EditorDocument = Pick<Model, "cells" | "metadata">;
type Message = Data.TaggedEnum<{
  ChangedEditorDocument: EditorDocument;
  ReleasedKernel: {};
  ReceivedKernelRuntime: { runtime: typeof S.Runtime.Type };
  ReceivedKernelRuntimeRemoved: { id: typeof S.RuntimeId.Type };
  ReceivedKernelRun: { run: typeof S.Run.Type };
  ReceivedKernelRunRemoved: { id: typeof S.RunId.Type };
  ReceivedKernelExecution: { execution: typeof S.Execution.Type };
  ReceivedKernelExecutionRemoved: { id: typeof S.ExecutionId.Type };
  ReceivedKernelOutput: { output: typeof S.Output.Type };
  ReceivedKernelConsole: { console: typeof S.Console.Type };
  ReceivedKernelConsoleRemoved: { id: typeof S.ItemId.Type };
  ReceivedKernelStreamReset: {};
  ReceivedKernelExit: {};
}>;
const Message = Data.taggedEnum<Message>();

const messageFromKernel = Kernel.Event.$match({
  Runtime: Message.ReceivedKernelRuntime,
  RuntimeRemoved: Message.ReceivedKernelRuntimeRemoved,
  Run: Message.ReceivedKernelRun,
  RunRemoved: Message.ReceivedKernelRunRemoved,
  Execution: Message.ReceivedKernelExecution,
  ExecutionRemoved: Message.ReceivedKernelExecutionRemoved,
  Output: Message.ReceivedKernelOutput,
  Console: Message.ReceivedKernelConsole,
  ConsoleRemoved: Message.ReceivedKernelConsoleRemoved,
  Reset: () => Message.ReceivedKernelStreamReset(),
  Exited: () => Message.ReceivedKernelExit(),
});

interface Update {
  readonly model: Model;
}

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
  document: vscode.NotebookDocument,
  previous: readonly Source[],
  opening = false,
) {
  const sources = new Map(previous.map((source) => [source.cell, source]));
  const assigned = new Set<CellId>();
  return document.getCells().map((cell, index) => {
    const source = sources.get(cell);
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    )
      return source;
    const initial = opening
      ? typeof cell.metadata.id === "string"
        ? cell.metadata.id
        : `editor/${index}`
      : undefined;
    const id =
      source?.id ??
      S.CellId.make(
        cell.metadata.id === "setup"
          ? "setup"
          : initial && !assigned.has(S.CellId.make(initial))
            ? initial
            : crypto.randomUUID(),
      );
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

/** Decide the next model and the work to issue after it is committed. */
function update(model: Model, message: Message): Update {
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
    const active = Option.getOrElse(HashMap.get(executionsByCell, id), () => [])
      .map((execution) => HashMap.getUnsafe(items, execution))
      .filter(hasExecution);
    const entries = active;
    return {
      results: entries.length
        ? HashMap.set(results, id, entries)
        : HashMap.remove(results, id),
    };
  }

  const releaseKernel = () => ({ ...model, ...empty });
  const changedDocument = ({ cells, metadata }: EditorDocument) => {
    if (model.cells === cells && model.metadata === metadata) return model;
    const ids = new Set(cells.map((cell) => cell.id));
    const removed = model.cells
      .filter((cell) => !ids.has(cell.id))
      .map((cell) => cell.id);
    return {
      ...model,
      cells,
      metadata,
      results: HashMap.removeMany(model.results, removed),
    };
  };

  const next = Message.$match(message, {
    ChangedEditorDocument: changedDocument,
    ReleasedKernel: releaseKernel,
    ReceivedKernelExit: releaseKernel,
    ReceivedKernelStreamReset: () => ({
      ...model,
      ...empty,
    }),
    ReceivedKernelRuntime: ({ runtime }) => ({
      ...model,
      runtime: Option.some(runtime),
    }),
    ReceivedKernelRuntimeRemoved: ({ id }) =>
      Option.exists(model.runtime, (runtime) => runtime.id === id)
        ? { ...model, runtime: Option.none<typeof S.Runtime.Type>() }
        : model,
    ReceivedKernelRun: ({ run }) => ({
      ...model,
      runs: HashMap.set(model.runs, run.id, run),
    }),
    ReceivedKernelRunRemoved: ({ id }) => ({
      ...model,
      runs: HashMap.remove(model.runs, id),
    }),
    ReceivedKernelExecution: ({ execution }) => {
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
    ReceivedKernelExecutionRemoved: ({ id }) => {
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
    ReceivedKernelOutput: ({ output }) => {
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
    ReceivedKernelConsole: ({ console: entry }) => {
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
    ReceivedKernelConsoleRemoved: ({ id }) => {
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
  return { model: next };
}

/** Bind one editor document to its kernel records and publish confirmed model changes. */
const bind = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  notebookId: typeof S.NotebookId.Type,
) {
  const state = yield* SubscriptionRef.make(
    Model.make({
      ...empty,
      id: notebookId,
      cells: readCells(document, [], true),
      metadata: document.metadata,
    }),
  );

  function commit(transition: (model: Model) => Update | undefined) {
    return SubscriptionRef.modifySome(state, (model) => {
      const next = transition(model);
      return [
        undefined,
        next && next.model !== model ? Option.some(next.model) : Option.none(),
      ] as const;
    });
  }
  function dispatch(message: Message) {
    return commit((model) => update(model, message));
  }
  let editorVersion = document.version;
  const readDocument = commit((previous) => {
    if (document.version === editorVersion) return undefined;
    editorVersion = document.version;
    const cells = readCells(document, previous.cells);
    return update(
      previous,
      Message.ChangedEditorDocument({ cells, metadata: document.metadata }),
    );
  });

  const releaseKernel = dispatch(Message.ReleasedKernel());
  // A replay becomes visible to subscribers as one confirmed model.
  const receiveKernelEvents = (batch: readonly Kernel.Event[]) =>
    commit((model) => {
      for (const event of batch)
        model = update(model, messageFromKernel(event)).model;
      return { model };
    });
  // The codec assigns IDs in file order. A saved reorder can give a late
  // editor different IDs from the ones already used by the running host.
  const rebind = (host: readonly LocalCell[]) =>
    commit((model) => {
      if (!host.length) return undefined;
      const matches = matchCells(
        host.map((c) => c.code),
        model.cells.map((c) => c.code.replaceAll("\r\n", "\n")),
      );
      const exact = matches.map((index, i) =>
        index !== undefined &&
        host[index].code === model.cells[i].code.replaceAll("\r\n", "\n")
          ? host[index].id
          : undefined,
      );
      const reserved = new Set(exact);
      const cells = model.cells.map((cell, i) => ({
        ...cell,
        id:
          exact[i] ??
          (reserved.has(cell.id)
            ? S.CellId.make(crypto.randomUUID())
            : cell.id),
      }));
      return update(
        model,
        Message.ChangedEditorDocument({ cells, metadata: model.metadata }),
      );
    });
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
          new DocumentError({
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
    );
    return { cells: declaration, targets };
  });
  return {
    current: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    readDocument,
    prepareRun,
    rebind,
    releaseKernel,
    receiveKernelEvents,
  };
});

export interface Target {
  readonly pythonExecutable: string;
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
  let firstAttachment = true;
  const connect = Effect.fnUntraced(function* (
    target: Target,
    attachOnly = false,
  ) {
    const child = yield* Scope.fork(scope);
    const kernel = yield* Kernel.make({
      notebookId,
      ...target,
      attachOnly,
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
    if (current) yield* disconnect(current);
    if (firstAttachment) {
      yield* state.rebind(kernel.initialCells);
      firstAttachment = false;
    }
    current = connection;
    yield* kernel.events.pipe(
      Stream.runForEach((batch) => {
        if (current !== connection) return Effect.void;
        if (batch.some(Kernel.Event.$is("Exited"))) connection.exited = true;
        return state.receiveKernelEvents(batch);
      }),
      Effect.forkIn(child),
    );
    return connection;
  });
  const run = Effect.fnUntraced(
    function* (cells: readonly vscode.NotebookCell[], target: Target) {
      let connection = current;
      if (
        connection &&
        (connection.exited ||
          connection.target.pythonExecutable !== target.pythonExecutable)
      ) {
        yield* disconnect(connection);
        connection = undefined;
      }
      const entry = connection ?? (yield* connect(target));
      const declaration = yield* state.prepareRun(cells);
      return yield* entry.kernel.run(declaration.cells, declaration.targets);
    },
    Effect.mapError(Kernel.asError),
    whileOpen,
  );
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
    observe: (target?: Target) =>
      target && !document.isUntitled && document.uri.scheme === "file"
        ? changes.pipe(
            Stream.drainFork(
              Launcher.availability(document.uri.fsPath).pipe(
                Stream.runForEach(() =>
                  whileOpen(
                    Effect.suspend(() =>
                      current &&
                      !current.exited &&
                      current.target.pythonExecutable ===
                        target.pythonExecutable
                        ? Effect.void
                        : connect(target, true).pipe(Effect.ignore),
                    ),
                  ),
                ),
                Effect.provideContext(context),
                Stream.fromEffect,
              ),
            ),
          )
        : changes,
    readDocument: state.readDocument,
  };
});
