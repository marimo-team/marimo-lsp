/**
 * The window host lists open marimo documents. Each has a stable id and a
 * read-only observation stream, even before Python starts. VS Code owns the
 * source. A child supplies runtime records and results in the chosen environment.
 *
 * A run syncs the editor with the child's last confirmed revision and submits
 * cell ids and etags. Code-mode insertions share that lock so a concurrent run
 * waits for the WorkspaceEdit. The lock is released once the run is accepted.
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Deferred,
  Effect,
  Equal,
  Exit,
  HashMap,
  Layer,
  Schema,
  ScopedCache,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";
import type * as vscode from "vscode";

import { LanguageId, NOTEBOOK_TYPE } from "../constants.ts";
import * as HostNotebook from "../host/HostNotebook.ts";
import type {
  CellId,
  ExecutionResult,
  Revision,
} from "../host/NotebookModel.ts";
import { syncCells } from "../host/syncCells.ts";
import type * as ExtensionContext from "../platform/ExtensionContext.ts";
import * as VsCode from "../platform/VsCode.ts";
import * as NotebookState from "./NotebookState.ts";

type Run = typeof Schemas.Run.Type;

export interface Target {
  readonly pythonExecutable: string;
}
export interface Interface {
  readonly list: Effect.Effect<readonly vscode.NotebookDocument[]>;
  readonly run: (
    cells: readonly vscode.NotebookCell[],
    target: Target,
  ) => Effect.Effect<Run | undefined, HostNotebook.Error>;
  readonly cancel: (
    document: vscode.NotebookDocument,
    run: Run,
  ) => Effect.Effect<Run, HostNotebook.Error>;
  readonly interrupt: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly restart: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<void, HostNotebook.Error>;
  readonly stop: (document: vscode.NotebookDocument) => Effect.Effect<void>;
  readonly observe: (
    document: vscode.NotebookDocument,
  ) => Stream.Stream<NotebookState.Observation>;
}
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/VsCodeHost",
) {}

interface Connection {
  readonly host: HostNotebook.Client;
  readonly scope: Scope.Closeable;
  readonly target: Target;
  readonly cells: Map<CellId, vscode.NotebookCell>;
  readonly retained: Map<vscode.NotebookCell, readonly ExecutionResult[]>;
  observed: Revision;
}

const decodeCells = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...Schemas.CellInput.fields,
      id: Schema.optional(Schemas.CellId),
    }),
  ),
);

const insertAdded = Effect.fnUntraced(function* (
  code: VsCode.Interface,
  document: vscode.NotebookDocument,
  connection: Connection,
  revision: Revision,
) {
  if (connection.observed === revision) return false;
  const { order } = revision.document;
  const existing = document.getCells();
  const positions = new Map(existing.map((cell, i) => [cell, i]));
  // Insert before the next surviving anchor. Adjacent additions share one edit.
  let index = existing.length;
  const groups = new Map<number, vscode.NotebookCellData[]>();
  const added = new Set<CellId>();
  for (let i = order.length - 1; i >= 0; --i) {
    const id = order[i];
    if (
      HashMap.has(connection.observed.cells, id) ||
      connection.cells.has(id)
    ) {
      const anchor = connection.cells.get(id);
      if (anchor) index = positions.get(anchor) ?? index;
      continue;
    }
    const cell = HashMap.getUnsafe(revision.cells, id);
    if (cell.code === null)
      return yield* Effect.fail(
        new HostNotebook.Error({
          message: "The host did not expose the source of the new cell.",
        }),
      );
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
  if (groups.size) {
    const edit = new code.WorkspaceEdit();
    edit.set(
      document.uri,
      Array.from(groups, ([index, cells]) =>
        code.NotebookEdit.insertCells(index, cells.reverse()),
      ),
    );
    if (!(yield* code.workspace.applyEdit(edit)))
      return yield* Effect.fail(
        new HostNotebook.Error({
          message: "VS Code could not insert the cells created by marimo.",
        }),
      );
    for (const cell of document.getCells()) {
      const id: unknown = cell.metadata.id;
      if (
        Schema.is(Schemas.CellId)(id) &&
        added.has(id) &&
        !positions.has(cell)
      )
        connection.cells.set(id, cell);
    }
  }
  connection.observed = revision;
  return added.size > 0;
});

const missing = () =>
  new HostNotebook.Error({
    message: "A requested cell is no longer in this notebook.",
  });
const sync = Effect.fnUntraced(function* (
  code: VsCode.Interface,
  document: vscode.NotebookDocument,
  connection: Connection,
  requested: readonly vscode.NotebookCell[],
  version: number,
) {
  let remapped = false;
  for (let writes = 0; ; writes++) {
    const revision = yield* connection.host.revision(version);
    if (yield* insertAdded(code, document, connection, revision))
      remapped = true;
    const cells = document.getCells();
    const indices = requested.map((cell) => cell.index);
    if (indices.some((index, i) => cells[index] !== requested[i]))
      return yield* Effect.fail(missing());
    const previous = [];
    for (const id of revision.document.order) {
      const cell = HashMap.getUnsafe(revision.cells, id);
      if (cell.code === null)
        return yield* Effect.fail(
          new HostNotebook.Error({
            message: "The host did not expose the source of every cell.",
          }),
        );
      previous.push({ ...cell, code: cell.code });
    }
    const ids = new Map(
      Array.from(connection.cells, ([id, cell]) => [cell, id]),
    );
    const local = yield* decodeCells(
      cells.map((cell) => ({
        ...cell.metadata,
        id:
          ids.get(cell) ?? (cell.metadata.id === "setup" ? "setup" : undefined),
        code: cell.document.getText().replaceAll("\r\n", "\n"),
      })),
    );
    const { order, changes } = syncCells(
      previous,
      local,
      revision.document.order_etag,
      () => Schemas.CellId.make(crypto.randomUUID()),
    );
    if (changes.length && writes >= 2)
      return yield* Effect.fail(
        new HostNotebook.Error({
          message: "The notebook changed again while preparing the run.",
        }),
      );
    const edit = changes.length
      ? yield* connection.host.edit(changes)
      : undefined;
    if (
      cells.length !== connection.cells.size ||
      cells.some((cell, i) => connection.cells.get(order[i]) !== cell)
    ) {
      connection.cells.clear();
      order.forEach((id, i) => connection.cells.set(id, cells[i]));
      remapped = true;
    }
    if (edit) {
      // The receipt can describe a later external edit. Get source and etags from
      // the confirmed model on the next pass, just as for an unchanged document.
      version = edit.document.version;
      continue;
    }
    return {
      remapped,
      targets: indices.map((index) => {
        const id = order[index];
        return { id, etag: HashMap.getUnsafe(revision.cells, id).etag };
      }),
    };
  }
});

const makeSession = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
) {
  const scope = yield* Effect.scope;
  const code = yield* VsCode.Service;
  const services = yield* Effect.context<
    | ExtensionContext.Service
    | HttpClient.HttpClient
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const closed = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
  let current: Connection | undefined;
  const notebookId = Schemas.NotebookId.make(crypto.randomUUID());
  const frames = yield* SubscriptionRef.make<NotebookState.Observation>({
    snapshot: true,
    state: {
      id: notebookId,
      cells: NotebookState.readCells(document, []),
      metadata: document.metadata,
      runs: HashMap.empty(),
      results: HashMap.empty(),
      runtime: undefined,
    },
  });

  const readDocument = SubscriptionRef.update(frames, ({ state }) => {
    const cells = NotebookState.readCells(document, state.cells);
    const members = new Set(cells.map((source) => source.cell));
    const removed = state.cells
      .map((source) => source.cell)
      .filter((cell) => !members.has(cell));
    for (const cell of removed) current?.retained.delete(cell);
    return {
      state: {
        ...state,
        cells,
        metadata: document.metadata,
        results: removed.length
          ? HashMap.removeMany(state.results, removed)
          : state.results,
      },
      snapshot: false,
      removed,
    };
  });
  const detach = SubscriptionRef.update(frames, ({ state }) => ({
    snapshot: true,
    state: {
      ...state,
      runtime: undefined,
      runs: HashMap.empty(),
      results: NotebookState.retained(state.results),
    },
  }));
  function publish(entry: Connection, frame: HostNotebook.Frame) {
    if (entry.host.closed.aborted) return detach;
    if (!frame.model.live) return Effect.void;
    return SubscriptionRef.update(frames, ({ state }) =>
      NotebookState.applyFrame(state, frame, entry.cells, entry.retained),
    );
  }
  const replay = (entry: Connection) =>
    Effect.flatMap(entry.host.frame, (frame) =>
      publish(entry, { ...frame, snapshot: true }),
    );
  const lock = yield* Semaphore.make(1);
  const whileOpen = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(
      lock.withPermit(effect),
      Deferred.await(closed).pipe(Effect.andThen(Effect.interrupt)),
    );

  const disconnect = Effect.fnUntraced(function* (connection: Connection) {
    current = undefined;
    yield* detach;
    yield* Scope.close(connection.scope, Exit.void);
  });
  const connect = Effect.fnUntraced(function* (target: Target) {
    const child = yield* Scope.fork(scope);
    const cells = new Map<CellId, vscode.NotebookCell>();
    const host = yield* HostNotebook.open({
      notebookId,
      onChange: (frame) =>
        current?.cells === cells ? publish(current, frame) : Effect.void,
      ...target,
      notebookPath: document.uri.fsPath,
    }).pipe(
      Scope.provide(child),
      Effect.provideContext(services),
      Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
    );
    const connection: Connection = {
      host,
      scope: child,
      target,
      cells,
      retained: new Map(SubscriptionRef.getUnsafe(frames).state.results),
      observed: host.initial,
    };
    // This reader lives with the child, including while its controller is deselected.
    yield* host.revisions.pipe(
      Stream.runForEach(() =>
        lock
          .withPermit(
            Effect.gen(function* () {
              const revision = yield* host.revision();
              if (
                current === connection &&
                (yield* insertAdded(code, document, connection, revision))
              ) {
                yield* readDocument;
                yield* replay(connection);
              }
            }),
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not apply a host notebook edit", cause),
            ),
          ),
      ),
      Effect.forkIn(child),
    );
    return connection;
  });
  const run = Effect.fnUntraced(function* (
    cells: readonly vscode.NotebookCell[],
    target: Target,
  ) {
    let connection = current;
    if (
      connection &&
      (connection.host.closed.aborted ||
        connection.target.pythonExecutable !== target.pythonExecutable)
    ) {
      yield* disconnect(connection);
      connection = undefined;
    }
    const entry = connection ?? (yield* connect(target));
    const submit = Effect.fnUntraced(function* (version = 0) {
      const { targets, remapped } = yield* sync(
        code,
        document,
        entry,
        cells,
        version,
      );
      if (remapped || current !== entry) {
        current = entry;
        yield* readDocument;
        yield* replay(entry);
      }
      return yield* entry.host.run(targets);
    });
    return yield* submit().pipe(
      Effect.catchTag("PreconditionFailedProblem", (error) =>
        submit(error.document.version),
      ),
      Effect.onError(() =>
        entry.host.closed.aborted || current !== entry
          ? disconnect(entry)
          : Effect.void,
      ),
    );
  }, whileOpen);
  const control = Effect.fnUntraced(function* (
    operation: "restart" | "stop" | "interrupt",
  ) {
    const entry = current;
    if (entry) yield* entry.host.control(operation);
  }, whileOpen);
  const cancel = Effect.fnUntraced(function* (run: Run) {
    if (
      !current ||
      notebookId !== run.notebook_id ||
      (yield* current.host.frame).model.runtime?.id !== run.runtime_id
    )
      return yield* Effect.fail(
        new HostNotebook.Error({
          message:
            "This run does not belong to the notebook's current runtime.",
        }),
      );
    return yield* current.host.cancel(run.id);
  }, whileOpen);
  const changes = Stream.suspend(() => {
    let first = true;
    return SubscriptionRef.changes(frames).pipe(
      Stream.map((frame) => {
        if (!first) return frame;
        first = false;
        return { ...frame, snapshot: true };
      }),
    );
  }).pipe(Stream.interruptWhen(Deferred.await(closed)));
  return { run, cancel, control, changes, readDocument };
});
function asError(cause: unknown) {
  const detail =
    cause && typeof cause === "object" && "detail" in cause && cause.detail;
  return new HostNotebook.Error({
    message:
      typeof detail === "string"
        ? detail
        : cause instanceof globalThis.Error
          ? cause.message
          : String(cause),
  });
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const list = Effect.map(code.workspace.getNotebookDocuments, (documents) =>
      documents.filter((document) => document.notebookType === NOTEBOOK_TYPE),
    );
    const sessions = yield* ScopedCache.make({
      lookup: makeSession,
      capacity: Infinity,
    });
    // VS Code may reopen the same URI with a different document object.
    const session = (document: vscode.NotebookDocument) =>
      document.isClosed
        ? Effect.interrupt
        : ScopedCache.get(sessions, Equal.byReferenceUnsafe(document));
    const edits = yield* code.workspace.subscribeNotebookChanges;
    yield* edits.pipe(
      Stream.filter(
        (event) =>
          event.notebook.notebookType === NOTEBOOK_TYPE &&
          !event.notebook.isClosed &&
          (event.contentChanges.length > 0 ||
            event.metadata !== undefined ||
            event.cellChanges.some(
              (change) =>
                change.document !== undefined || change.metadata !== undefined,
            )),
      ),
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          const entry = yield* ScopedCache.getOption(
            sessions,
            Equal.byReferenceUnsafe(event.notebook),
          );
          if (entry._tag === "Some") yield* entry.value.readDocument;
        }),
      ),
      Effect.forkScoped,
    );
    const lifecycle = yield* code.workspace.subscribeNotebookLifecycle;
    yield* lifecycle.pipe(
      Stream.filter((e) => e.type === "closed"),
      Stream.runForEach(({ document }) =>
        ScopedCache.invalidate(sessions, Equal.byReferenceUnsafe(document)),
      ),
      Effect.forkScoped,
    );

    const run = Effect.fn("VsCodeHost.run")(function* (
      cells: readonly vscode.NotebookCell[],
      target: Target,
    ) {
      if (!cells.length) return undefined;
      const document = cells[0].notebook;
      if (document.uri.scheme !== "file" || document.isUntitled)
        return yield* Effect.fail(
          new HostNotebook.Error({
            message:
              "Save the notebook to a local Python file before running cells.",
          }),
        );
      const entry = yield* session(document);
      return yield* entry.run(cells, target).pipe(Effect.mapError(asError));
    });
    const interrupt = Effect.fn("VsCodeHost.interrupt")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.control("interrupt").pipe(Effect.ignore({ log: true }));
    });
    const restart = Effect.fn("VsCodeHost.restart")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.control("restart").pipe(Effect.mapError(asError));
    });
    const stop = Effect.fn("VsCodeHost.stop")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.control("stop").pipe(Effect.ignore({ log: true }));
    });
    const cancel = Effect.fn("VsCodeHost.cancel")(function* (
      document: vscode.NotebookDocument,
      run: Run,
    ) {
      const entry = yield* session(document);
      return yield* entry.cancel(run).pipe(Effect.mapError(asError));
    });
    const observe = (document: vscode.NotebookDocument) =>
      Stream.unwrap(
        session(document).pipe(Effect.map((entry) => entry.changes)),
      );
    return Service.of({ list, run, interrupt, restart, stop, cancel, observe });
  }),
);
