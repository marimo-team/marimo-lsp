/** The editor document and the execution records for one open notebook.
 * The editor supplies cells and their identities. The kernel supplies records
 * that may refer to one another before either the cell or execution arrives.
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
import { IdGenerator } from "effect/ai/IdGenerator";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type * as vscode from "vscode";

import { VscodeNotebookCellSchema } from "../../commands/Invocation.ts";
import { LanguageId } from "../../constants.ts";
import * as Kernel from "../../host/notebook/Kernel.ts";
import type * as ExtensionContext from "../../platform/ExtensionContext.ts";
import * as VsCode from "../../platform/VsCode.ts";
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
  retained: Results,
});
export type Model = typeof Model.Type;

type EditorDocument = Pick<Model, "cells" | "metadata">;
type Message = Data.TaggedEnum<{
  ChangedEditorDocument: EditorDocument;
  ReleasedKernel: {};
  RequestedCodeModeEdit: { change: Kernel.CodeModeChange };
  SucceededApplyCodeModeChange: EditorDocument;
  FailedApplyCodeModeChange: { reason: string };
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

type Command = Data.TaggedEnum<{
  ApplyCodeModeChange: { change: Kernel.CodeModeChange };
  LogEditFailure: { reason: string };
}>;
const Command = Data.taggedEnum<Command>();

interface Update {
  readonly model: Model;
  readonly commands: readonly Command[];
}

const empty: Omit<Model, "id" | "cells" | "metadata" | "retained"> = {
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
  pending: Set<CellId>,
  reload?: number,
) {
  const sources = new Map(previous.map((source) => [source.cell, source]));
  const cells = document.getCells().map((cell) => {
    const source = sources.get(cell);
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    )
      return source;
    return {
      id:
        source?.id ??
        (cell.metadata.id === "setup"
          ? S.CellId.make("setup")
          : pending.delete(cell.metadata.id)
            ? S.CellId.make(cell.metadata.id)
            : S.CellId.make(crypto.randomUUID())),
      cell: Equal.byReferenceUnsafe(cell),
      code: cell.document.getText(),
      metadata: cell.metadata,
      version: cell.document.version,
    };
  });
  if (reload === undefined) return cells;
  const handles = new Set(cells.map((source) => source.cell));
  const removed = previous.filter((source) => !handles.has(source.cell));
  const added = cells.filter(
    (source) =>
      !sources.has(source.cell) && source.metadata.marimoLoadId === reload,
  );
  const replacements = matchReload(removed, added);
  const identities = new Map(
    removed.map((source) => [replacements.get(source.cell), source.id]),
  );
  return cells.map((source) => {
    const id = identities.get(source.cell);
    return id === undefined ? source : { ...source, id };
  });
}

/** A reload can replace editor handles while the host still has the same cells. */
function matchReload(removed: readonly Source[], added: readonly Source[]) {
  const replacements = new Map<vscode.NotebookCell, vscode.NotebookCell>();
  const oldSetup = removed.find((s) => s.metadata.id === "setup");
  const newSetup = added.find((s) => s.metadata.id === "setup");
  if (oldSetup && newSetup) replacements.set(oldSetup.cell, newSetup.cell);

  const before = removed.filter((s) => s.metadata.id !== "setup");
  const after = added.filter((s) => s.metadata.id !== "setup");
  const matches = matchCells(
    before.map((s) => s.code),
    after.map((s) => s.code),
  );
  matches.forEach((old, i) => {
    if (old !== undefined) replacements.set(before[old].cell, after[i].cell);
  });
  return replacements;
}

export function isRetainedResult({ execution }: ExecutionItems) {
  const { state } = execution.value;
  return (
    state.status === "completed" &&
    !(state.outcome.kind === "skipped" && state.outcome.reason === "superseded")
  );
}

/** Only completed results can outlive their Python environment. */
function retained(results: Results) {
  let kept: Results = HashMap.empty();
  for (const [cell, entries] of results) {
    const completed = entries.every(isRetainedResult)
      ? entries
      : entries.filter(isRetainedResult);
    if (completed.length) kept = HashMap.set(kept, cell, completed);
  }
  return kept;
}

function executionCell(group: Items) {
  return Option.flatMapNullishOr(group.execution, ({ cell_id }) => cell_id);
}

/** Decide the next model and the work to issue after it is committed. */
function update(model: Model, message: Message): Update {
  const commands: Command[] = [];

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
  ): Pick<Model, "results" | "retained"> {
    const { results, retained } = model;
    if (Option.isNone(cell)) return { results, retained };
    const id = cell.value;
    const active = Option.getOrElse(HashMap.get(executionsByCell, id), () => [])
      .map((execution) => HashMap.getUnsafe(items, execution))
      .filter(hasExecution);
    const saved = HashMap.get(retained, id);
    const keep = Option.isSome(saved) && !active.some(isRetainedResult);
    const entries = keep
      ? active.length
        ? [...saved.value, ...active]
        : saved.value
      : active;
    return {
      retained: keep ? retained : HashMap.remove(retained, id),
      results: entries.length
        ? HashMap.set(results, id, entries)
        : HashMap.remove(results, id),
    };
  }

  const releaseKernel = () => {
    const saved = retained(model.results);
    return { ...model, ...empty, retained: saved, results: saved };
  };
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
      retained: HashMap.removeMany(model.retained, removed),
    };
  };

  const next = Message.$match(message, {
    ChangedEditorDocument: changedDocument,
    SucceededApplyCodeModeChange: changedDocument,
    ReleasedKernel: releaseKernel,
    ReceivedKernelExit: releaseKernel,
    FailedApplyCodeModeChange: ({ reason }) => {
      commands.push(Command.LogEditFailure({ reason }));
      return model;
    },
    RequestedCodeModeEdit: ({ change }) => {
      commands.push(Command.ApplyCodeModeChange({ change }));
      return model;
    },
    ReceivedKernelStreamReset: () => ({
      ...model,
      ...empty,
      results: model.retained,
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
  return { model: next, commands };
}

/** Bind one editor document to its kernel records and publish confirmed model changes. */
const bind = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  notebookId: typeof S.NotebookId.Type,
) {
  const code = yield* VsCode.Service;
  const pending = new Set<CellId>();
  const state = yield* SubscriptionRef.make(
    Model.make({
      ...empty,
      retained: empty.results,
      id: notebookId,
      cells: readCells(document, [], pending),
      metadata: document.metadata,
    }),
  );

  // Each reader commits its transition, then runs its commands on its own fiber.
  // A command-only transition leaves the painter's model stream alone.
  function commit(
    transition: (model: Model) => Update | undefined,
  ): Effect.Effect<void> {
    return Effect.gen(function* () {
      const commands = yield* SubscriptionRef.modifySome(state, (model) => {
        const next = transition(model);
        return [
          next?.commands ?? [],
          next && next.model !== model
            ? Option.some(next.model)
            : Option.none(),
        ] as const;
      });
      for (const command of commands) yield* runCommand(command);
    });
  }
  function dispatch(message: Message) {
    return commit((model) => update(model, message));
  }
  function runCommand(command: Command): Effect.Effect<void> {
    return Command.$match(command, {
      ApplyCodeModeChange: ({ change }) =>
        applyCodeModeChange(change).pipe(
          Effect.catch((error) =>
            dispatch(
              Message.FailedApplyCodeModeChange({ reason: error.message }),
            ),
          ),
        ),
      LogEditFailure: ({ reason }) =>
        Effect.logWarning("Could not apply a host notebook edit", reason),
    });
  }

  let editorVersion = document.version;
  let loadId: unknown = document.metadata.marimoLoadId;
  const readEditorDocument = (
    _tag: "ChangedEditorDocument" | "SucceededApplyCodeModeChange",
  ) =>
    commit((previous) => {
      const nextLoad: unknown = document.metadata.marimoLoadId;
      const reload =
        typeof nextLoad === "number" && nextLoad !== loadId
          ? nextLoad
          : undefined;
      if (document.version === editorVersion && reload === undefined)
        return _tag === "ChangedEditorDocument"
          ? undefined
          : update(
              previous,
              Message[_tag]({
                cells: previous.cells,
                metadata: previous.metadata,
              }),
            );
      editorVersion = document.version;
      loadId = nextLoad;
      const cells = readCells(document, previous.cells, pending, reload);
      return update(
        previous,
        Message[_tag]({
          cells,
          metadata: document.metadata,
        }),
      );
    });
  const readDocument = readEditorDocument("ChangedEditorDocument");
  const applyCodeModeChange = Effect.fnUntraced(function* ({
    order,
    created,
  }: Kernel.CodeModeChange) {
    yield* readDocument;
    const existing = SubscriptionRef.getUnsafe(state).cells;
    const positions = new Map(existing.map((source, i) => [source.id, i]));
    // Insert before the next surviving anchor. Adjacent additions share one edit.
    let index = existing.length;
    const groups = new Map<number, vscode.NotebookCellData[]>();
    const added = new Set<CellId>();
    for (let i = order.length - 1; i >= 0; --i) {
      const id = order[i];
      const cell = created.get(id);
      if (!cell || positions.has(id)) {
        index = positions.get(id) ?? index;
        continue;
      }
      const data = new code.NotebookCellData(
        code.NotebookCellKind.Code,
        cell.code,
        LanguageId.Python,
      );
      data.metadata = { id, name: cell.name, config: cell.config };
      const group = groups.get(index) ?? [];
      group.push(data);
      groups.set(index, group);
      added.add(id);
    }
    if (!groups.size)
      return yield* readEditorDocument("SucceededApplyCodeModeChange");

    const edit = new code.WorkspaceEdit();
    edit.set(
      document.uri,
      Array.from(groups, ([index, cells]) =>
        code.NotebookEdit.insertCells(index, cells.reverse()),
      ),
    );
    for (const id of added) pending.add(id);
    return yield* Effect.gen(function* () {
      if (!(yield* code.workspace.applyEdit(edit)))
        return yield* Effect.fail(
          new DocumentError({
            message: "VS Code could not insert the cells created by marimo.",
          }),
        );
      return yield* readEditorDocument("SucceededApplyCodeModeChange");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const id of added) pending.delete(id);
        }),
      ),
    );
  });

  const releaseKernel = dispatch(Message.ReleasedKernel());
  // A replay becomes visible to subscribers as one confirmed model.
  const receiveKernelEvents = (batch: readonly Kernel.Event[]) =>
    commit((model) => {
      const commands: Command[] = [];
      for (const event of batch) {
        const next = update(model, messageFromKernel(event));
        model = next.model;
        commands.push(...next.commands);
      }
      return { model, commands };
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
    releaseKernel,
    receiveKernelEvents,
    receiveCodeModeChange: (change: Kernel.CodeModeChange) =>
      dispatch(Message.RequestedCodeModeEdit({ change })),
  };
});

export interface Target {
  readonly pythonExecutable: string;
}

interface Connection {
  readonly kernel: Kernel.Kernel;
  readonly scope: Scope.Closeable;
  readonly target: Target;
  exited: boolean;
}

export const make = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
) {
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<
    | ExtensionContext.Service
    | HttpClient.HttpClient
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const closed = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
  let current: Connection | undefined;
  const ids = yield* IdGenerator;
  const notebookId = S.NotebookId.make(yield* ids.generateId());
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
    const child = yield* Scope.fork(scope);
    const kernel = yield* Kernel.open({
      notebookId,
      ...target,
      notebookPath: document.uri.fsPath,
    }).pipe(
      Scope.provide(child),
      Effect.provideContext(services),
      Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
    );
    const connection: Connection = {
      kernel,
      scope: child,
      target,
      exited: false,
    };
    current = connection;
    yield* kernel.events.pipe(
      Stream.runForEach((batch) => {
        if (current !== connection) return Effect.void;
        if (batch.some(Kernel.Event.$is("Exited"))) connection.exited = true;
        return state.receiveKernelEvents(batch);
      }),
      Effect.forkIn(child),
    );
    yield* kernel.codeModeChanges.pipe(
      Stream.runForEach((change) =>
        lock.withPermit(state.receiveCodeModeChange(change)),
      ),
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
  const control = Effect.fnUntraced(function* (
    operation: "restart" | "stop" | "interrupt",
  ) {
    const entry = current;
    if (entry) yield* entry.kernel.control(operation);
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
    control,
    changes,
    readDocument: state.readDocument,
  };
});
