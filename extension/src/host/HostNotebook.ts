/**
 * VS Code owns the document. Before each run, resume the host's document stream.
 * An unchanged editor and an empty replay can reuse the last sync's cell etags.
 * A changed document is reconciled against a full snapshot. The host owns all
 * results. Each subscriber reads its own snapshot and follows live records.
 * Closing a document releases its child. Stopping a runtime keeps the child.
 */
import type * as Host from "@marimo-team/host-protocol/Host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Data,
  Deferred,
  Effect,
  Equal,
  Exit,
  Layer,
  Option,
  Result,
  Schema,
  ScopedCache,
  Schedule,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import type { HttpClient } from "effect/http";
import type { HttpApiClient } from "effect/http-api";
import type { ChildProcessSpawner } from "effect/process";
import type * as vscode from "vscode";

import type * as ExtensionContext from "../platform/ExtensionContext.ts";
import * as VsCode from "../platform/VsCode.ts";
import { cellEvents, type Update } from "./cellEvents.ts";
import * as Launcher from "./Launcher.ts";
import { syncCells } from "./syncCells.ts";

export type { CellEvent, Update } from "./cellEvents.ts";

export interface Target {
  readonly pythonExecutable: string;
}

export class Error extends Data.TaggedError("HostNotebook.Error")<{
  readonly message: string;
}> {}

export interface Interface {
  readonly run: (
    cells: readonly vscode.NotebookCell[],
    target: Target,
  ) => Effect.Effect<void, Error>;
  readonly interrupt: (
    notebook: vscode.NotebookDocument,
  ) => Effect.Effect<void>;
  readonly restart: (
    notebook: vscode.NotebookDocument,
  ) => Effect.Effect<void, Error>;
  readonly stop: (notebook: vscode.NotebookDocument) => Effect.Effect<void>;
  readonly subscribe: (
    notebook: vscode.NotebookDocument,
  ) => Stream.Stream<Update>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/HostNotebook",
) {}

type CellId = typeof Schemas.CellId.Type;
interface SyncedCell {
  readonly index: number;
  readonly textDocument: vscode.TextDocument;
  readonly textVersion: number;
  readonly metadata: vscode.NotebookCell["metadata"];
  readonly target: typeof Schemas.RequestedCell.Type;
}

interface Connection {
  readonly client: HttpApiClient.ForApi<typeof Host.Api>["Notebook"];
  readonly params: { readonly notebookId: typeof Schemas.NotebookId.Type };
  readonly closed: AbortSignal;
  readonly target: Target;
  readonly scope: Scope.Closeable;
  readonly cells: Map<CellId, vscode.NotebookCell>;
  readonly local: Map<vscode.NotebookCell, SyncedCell>;
  cursor?: string;
}

function mutation(connection: Connection) {
  return {
    params: connection.params,
    headers: { idempotencyKey: crypto.randomUUID() },
  };
}

const connect = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  target: Target,
  scope: Scope.Closeable,
) {
  const { client, closed } = yield* Launcher.start({
    ...target,
    notebookPath: document.uri.fsPath,
  });
  const catalog = yield* client.Host.events({
    query: { kinds: "notebook" },
    headers: {},
  });
  const id = yield* catalog.pipe(
    Stream.takeWhile((e) => e.event !== "ready"),
    Stream.filterMap((e) =>
      e.event === "notebook"
        ? Result.succeed(e.data.notebook.id)
        : Result.failVoid,
    ),
    Stream.runHead,
  );
  if (Option.isNone(id))
    return yield* Effect.fail(
      new Error({ message: "The host did not open the notebook." }),
    );
  return {
    client: client.Notebook,
    closed,
    params: { notebookId: id.value },
    target,
    scope,
    cells: new Map<CellId, vscode.NotebookCell>(),
    local: new Map<vscode.NotebookCell, SyncedCell>(),
  } satisfies Connection;
});

const decodeMetadata = Schema.decodeUnknownEffect(
  Schema.Struct({
    name: Schemas.CellInput.fields.name,
    config: Schemas.CellInput.fields.config,
  }),
);

const readDocument = Effect.fnUntraced(function* (
  connection: Connection,
  cursor?: string,
) {
  const stream = yield* connection.client.events({
    params: connection.params,
    query: { kinds: "document,cell" },
    headers: cursor === undefined ? {} : { cursor },
  });
  const events = yield* stream.pipe(
    Stream.takeUntil((e) => e.event === "ready"),
    Stream.runCollect,
  );
  const ready = events.pop();
  if (ready?.event !== "ready")
    return yield* Effect.fail(
      new Error({ message: "The host did not send a complete document." }),
    );
  return { cursor: ready.id, events };
});

const sync = Effect.fnUntraced(function* (
  connection: Connection,
  document: vscode.NotebookDocument,
  requested: readonly vscode.NotebookCell[],
) {
  let snapshot = yield* readDocument(connection, connection.cursor);
  if (
    connection.cursor !== undefined &&
    snapshot.events[0]?.event !== "reset"
  ) {
    const unchanged =
      snapshot.events.length === 0 &&
      document.cellCount === connection.local.size &&
      document.getCells().every((cell, index) => {
        const previous = connection.local.get(cell);
        const textDocument = cell.document;
        return (
          previous?.index === index &&
          previous.textDocument === textDocument &&
          previous.textVersion === textDocument.version &&
          previous.metadata === cell.metadata
        );
      });
    if (unchanged) {
      connection.cursor = snapshot.cursor;
      const cells = yield* Effect.forEach(requested, (cell) => {
        const previous = connection.local.get(cell);
        return previous
          ? Effect.succeed(previous.target)
          : Effect.fail(missingCell());
      });
      return { remapped: false, cells };
    }
    snapshot = yield* readDocument(connection);
  }
  const remote = snapshot.events.find((e) => e.event === "document")?.data
    .document;
  if (!remote)
    return yield* Effect.fail(
      new Error({ message: "The host did not send a complete document." }),
    );
  const byId = new Map(
    snapshot.events.flatMap((e) =>
      e.event === "cell" ? [[e.data.cell.id, e.data.cell] as const] : [],
    ),
  );
  const previous = yield* Effect.forEach(remote.order, (id) => {
    const cell = byId.get(id);
    return cell?.code == null
      ? Effect.fail(
          new Error({
            message: "The host did not expose the source of every cell.",
          }),
        )
      : Effect.succeed({ ...cell, code: cell.code });
  });
  const cells = document.getCells();
  const local = yield* Effect.forEach(
    cells,
    Effect.fnUntraced(function* (cell) {
      const metadata = cell.metadata;
      const textDocument = cell.document;
      const textVersion = textDocument.version;
      const code = textDocument.getText().replaceAll("\r\n", "\n");
      return {
        ...(yield* decodeMetadata(metadata)),
        metadata,
        textDocument,
        textVersion,
        id:
          connection.local.get(cell)?.target.id ??
          (metadata.id === "setup" ? Schemas.CellId.make("setup") : undefined),
        code,
      };
    }),
  );
  const { order, changes } = syncCells(previous, local, remote.order_etag, () =>
    Schemas.CellId.make(crypto.randomUUID()),
  );
  const indices = requested.map((cell) => cell.index);
  if (indices.some((index, i) => cells[index] !== requested[i]))
    return yield* Effect.fail(missingCell());
  const edit = changes.length
    ? yield* connection.client.edit({
        ...mutation(connection),
        payload: { changes },
      })
    : undefined;
  const remapped =
    cells.some((cell, i) => connection.cells.get(order[i]) !== cell) ||
    cells.length !== connection.cells.size;
  connection.cells.clear();
  connection.local.clear();
  const targets = order.map((id, index) => {
    const cell = cells[index];
    const { metadata, textDocument, textVersion } = local[index];
    const target = { id, etag: edit?.cells[id]?.etag ?? byId.get(id)?.etag };
    connection.cells.set(id, cell);
    connection.local.set(cell, {
      index,
      textDocument,
      metadata,
      textVersion,
      target,
    });
    return target;
  });
  // An edit response has no stream cursor. Verify it with a snapshot on the next run.
  connection.cursor = edit ? undefined : snapshot.cursor;
  return { remapped, cells: indices.map((index) => targets[index]) };
});

function missingCell() {
  return new Error({
    message: "A requested cell is no longer in this notebook.",
  });
}

const waitForRuntime = Effect.fnUntraced(function* (
  connection: Connection,
  runtime: typeof Schemas.Runtime.Type,
  until: "ready" | "ended",
) {
  if (runtime.state.status === until) return undefined;
  const events = yield* connection.client.events({
    params: connection.params,
    query: { kinds: "runtime" },
    headers: {},
  });
  const state = yield* events.pipe(
    Stream.filterMap((event) => {
      if (event.event === "runtime" && event.data.runtime.id === runtime.id) {
        const state = event.data.runtime.state;
        if (state.status === until || state.status === "ended")
          return Result.succeed(state);
      }
      return Result.failVoid;
    }),
    Stream.runHead,
    Effect.timeout("60 seconds"),
  );
  if (Option.isSome(state) && state.value.status === until) return undefined;
  const outcome =
    Option.isSome(state) && state.value.status === "ended"
      ? state.value.outcome
      : undefined;
  return yield* Effect.fail(
    new Error({
      message:
        (outcome?.kind === "failed" && outcome.message) ||
        "The kernel stopped before it was ready.",
    }),
  );
});

const emptySnapshot: Update = { snapshot: true, events: [] };

const makeSession = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
) {
  const scope = yield* Effect.scope;
  const closed = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
  const current = yield* SubscriptionRef.make<Connection | undefined>(
    undefined,
  );
  const lock = yield* Semaphore.make(1);
  const services = yield* Effect.context<
    | ExtensionContext.Service
    | HttpClient.HttpClient
    | ChildProcessSpawner.ChildProcessSpawner
  >();

  const whileOpen = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(
      lock.withPermit(effect),
      Deferred.await(closed).pipe(Effect.andThen(Effect.interrupt)),
    );

  const disconnect = Effect.fnUntraced(function* (connection: Connection) {
    yield* SubscriptionRef.set(current, undefined);
    yield* Scope.close(connection.scope, Exit.void);
  });

  const run = Effect.fnUntraced(function* (
    cells: readonly vscode.NotebookCell[],
    target: Target,
  ) {
    let connection = yield* SubscriptionRef.get(current);
    if (
      connection &&
      (connection.closed.aborted ||
        connection.target.pythonExecutable !== target.pythonExecutable)
    ) {
      yield* disconnect(connection);
      connection = undefined;
    }
    if (!connection) {
      const child = yield* Scope.fork(scope);
      connection = yield* connect(document, target, child).pipe(
        Scope.provide(child),
        Effect.provideContext(services),
        Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
      );
    }
    const host = connection;
    const submit = Effect.gen(function* () {
      const synced = yield* sync(host, document, cells);
      if (SubscriptionRef.getUnsafe(current) !== host || synced.remapped)
        yield* SubscriptionRef.set(current, host);
      const runtime = yield* host.client.start({
        ...mutation(host),
        payload: {},
      });
      yield* waitForRuntime(host, runtime.body, "ready");
      yield* host.client.run({
        ...mutation(host),
        payload: { cells: synced.cells },
      });
    });
    yield* submit.pipe(
      Effect.catchTag("PreconditionFailedProblem", () => {
        // The host rejected the edit or run before applying it.
        host.cursor = undefined;
        return submit;
      }),
      Effect.onError(() =>
        host.closed.aborted || SubscriptionRef.getUnsafe(current) !== host
          ? disconnect(host)
          : Effect.void,
      ),
    );
  }, whileOpen);

  const control = Effect.fnUntraced(function* (
    operation: "restart" | "stop" | "interrupt",
  ) {
    const host = yield* SubscriptionRef.get(current);
    if (!host) return;
    const runtime = yield* host.client[operation](mutation(host));
    if (operation !== "interrupt")
      yield* waitForRuntime(
        host,
        runtime,
        operation === "stop" ? "ended" : "ready",
      );
  }, whileOpen);

  const updates = SubscriptionRef.changes(current).pipe(
    Stream.switchMap((host) =>
      host
        ? cellEvents(
            Stream.unwrap(
              host.client.events({
                params: host.params,
                headers: {},
                query: { kinds: "execution,console,output" },
              }),
            ),
            host.cells,
          ).pipe(
            Stream.catch((error) =>
              Stream.fromEffectDrain(
                Effect.logWarning("Notebook result stream closed").pipe(
                  Effect.annotateLogs({ error }),
                ),
              ),
            ),
            Stream.concat(Stream.make(emptySnapshot)),
            Stream.repeat(Schedule.spaced("1 second")),
            Stream.takeUntil(() => host.closed.aborted),
          )
        : Stream.make(emptySnapshot),
    ),
    Stream.interruptWhen(Deferred.await(closed)),
  );
  return { run, control, updates };
});

function asError(cause: unknown) {
  const detail =
    cause && typeof cause === "object" && "detail" in cause && cause.detail;
  return new Error({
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
    const sessions = yield* ScopedCache.make({
      lookup: makeSession,
      capacity: Infinity,
    });
    // VS Code may reopen the same URI with a different document object.
    const session = (document: vscode.NotebookDocument) =>
      document.isClosed
        ? Effect.interrupt
        : ScopedCache.get(sessions, Equal.byReferenceUnsafe(document));
    const lifecycle = yield* code.workspace.subscribeNotebookLifecycle;
    yield* lifecycle.pipe(
      Stream.filter((e) => e.type === "closed"),
      Stream.runForEach(({ document }) =>
        ScopedCache.invalidate(sessions, Equal.byReferenceUnsafe(document)),
      ),
      Effect.forkScoped,
    );

    const run = Effect.fn("HostNotebook.run")(function* (
      cells: readonly vscode.NotebookCell[],
      target: Target,
    ) {
      if (!cells.length) return undefined;
      const document = cells[0].notebook;
      if (document.uri.scheme !== "file" || document.isUntitled)
        return yield* Effect.fail(
          new Error({
            message:
              "Save the notebook to a local Python file before running cells.",
          }),
        );
      const entry = yield* session(document);
      return yield* entry.run(cells, target).pipe(Effect.mapError(asError));
    });
    const interrupt = Effect.fn("HostNotebook.interrupt")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.control("interrupt").pipe(Effect.ignore({ log: true }));
    });
    const restart = Effect.fn("HostNotebook.restart")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.control("restart").pipe(Effect.mapError(asError));
    });
    const stop = Effect.fn("HostNotebook.stop")(function* (
      document: vscode.NotebookDocument,
    ) {
      const entry = yield* session(document);
      yield* entry.control("stop").pipe(Effect.ignore({ log: true }));
    });
    const subscribe = (document: vscode.NotebookDocument) =>
      Stream.unwrap(
        session(document).pipe(Effect.map((entry) => entry.updates)),
      );
    return Service.of({ run, interrupt, restart, stop, subscribe });
  }),
);
