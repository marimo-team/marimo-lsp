/**
 * Runs VS Code's notebook cells in the selected Python environment.
 *
 * @module
 *
 * VS Code owns the notebook. Before each run, the kernel waits for marimo
 * to confirm the editor's cell contents and order. Cells created in Python
 * flow back to the editor through `codeModeChanges`.
 */
import type * as Protocol from "@marimo-team/host-protocol/Notebook";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Data,
  Effect,
  HashMap,
  Queue,
  Option,
  Result,
  Schema,
  type Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import {
  planCellEdit,
  LocalCell,
} from "../../binding/notebook/planCellEdit.ts";
import type * as ExtensionContext from "../../platform/ExtensionContext.ts";
import * as Launcher from "../Launcher.ts";

type CellId = typeof Schemas.CellId.Type;
type Run = typeof Schemas.Run.Type;

export const CodeModeChange = Schema.Struct({
  order: Schema.Array(Schemas.CellId),
  created: Schema.ReadonlyMap(Schemas.CellId, LocalCell),
});
export type CodeModeChange = typeof CodeModeChange.Type;

export type Event = Data.TaggedEnum<{
  Runtime: { runtime: typeof Schemas.Runtime.Type };
  RuntimeRemoved: { id: typeof Schemas.RuntimeId.Type };
  Run: { run: typeof Schemas.Run.Type };
  RunRemoved: { id: typeof Schemas.RunId.Type };
  Execution: { execution: typeof Schemas.Execution.Type };
  ExecutionRemoved: { id: typeof Schemas.ExecutionId.Type };
  Output: { output: typeof Schemas.Output.Type };
  Console: { console: typeof Schemas.Console.Type };
  ConsoleRemoved: { id: typeof Schemas.ItemId.Type };
  Reset: {};
  Exited: {};
}>;
export const Event = Data.taggedEnum<Event>();

export class Error extends Data.TaggedError("Kernel.Error")<{
  readonly message: string;
}> {}

export function asError(cause: unknown) {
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

/** Closing the owning scope releases this client's attachment to the kernel. */
export interface Interface {
  /** Ordered source from an existing session, available before its output replay. */
  readonly initialCells: readonly LocalCell[];
  /** Bring the host up to date with the editor's `cells`, then run `targets`. */
  readonly run: (
    cells: readonly LocalCell[],
    targets: readonly CellId[],
  ) => Effect.Effect<Run, Error>;
  readonly cancel: (
    runId: typeof Schemas.RunId.Type,
  ) => Effect.Effect<Run, Error>;
  readonly interrupt: Effect.Effect<void, Error>;
  readonly restart: Effect.Effect<void, Error>;
  readonly stop: Effect.Effect<void, Error>;
  /** A snapshot or a replay after a reconnect arrives as one batch. */
  readonly events: Stream.Stream<readonly Event[]>;
  /** Cells created by Python for the editor to insert. */
  readonly codeModeChanges: Stream.Stream<CodeModeChange>;
}

interface Options {
  readonly attachOnly?: boolean;
  readonly controllerId?: string;
  readonly notebookPath: string;
  readonly pythonExecutable: string;
  /** The editor's id for the notebook, stamped on the runs and runtimes it sees. */
  readonly notebookId: typeof Schemas.NotebookId.Type;
}

interface ConfirmedRevision {
  readonly document: typeof Schemas.Document.Type;
  readonly cells: HashMap.HashMap<CellId, typeof Schemas.Cell.Type>;
}

/** Tracks the revision Python has confirmed for the kernel's next run. */
interface KernelDocument {
  readonly live: boolean;
  readonly runtime: Option.Option<typeof Schemas.Runtime.Type>;
  readonly staged: {
    readonly document: Option.Option<typeof Schemas.Document.Type>;
    readonly cells: ConfirmedRevision["cells"];
  };
  readonly confirmed: Option.Option<ConfirmedRevision>;
}

const emptyDocument: KernelDocument = {
  live: false,
  runtime: Option.none(),
  staged: { document: Option.none(), cells: HashMap.empty() },
  confirmed: Option.none(),
};

function confirmRevision(model: KernelDocument): KernelDocument {
  const { document, cells } = model.staged;
  return {
    ...model,
    confirmed: Option.map(document, (document) => ({ document, cells })),
  };
}

/** Stages cell records until `ready` closes a snapshot or `document` closes a live edit. */
function updateKernelDocument(
  model: KernelDocument,
  event: Protocol.StreamEvent,
): KernelDocument {
  const { staged } = model;
  switch (event.event) {
    case "reset":
    case "notebook.removed":
      return emptyDocument;
    case "ready":
      return confirmRevision({ ...model, live: true });
    case "runtime":
      return { ...model, runtime: Option.some(event.data.runtime) };
    case "runtime.removed":
      return {
        ...model,
        runtime: Option.filter(model.runtime, (r) => r.id !== event.data.id),
      };
    case "cell": {
      const { cell } = event.data;
      return {
        ...model,
        staged: { ...staged, cells: HashMap.set(staged.cells, cell.id, cell) },
      };
    }
    case "cell.removed":
      return {
        ...model,
        staged: {
          ...staged,
          cells: HashMap.remove(staged.cells, event.data.id),
        },
      };
    case "document": {
      const next = {
        ...model,
        staged: { ...staged, document: Option.some(event.data.document) },
      };
      return model.live ? confirmRevision(next) : next;
    }
    default:
      return model;
  }
}

function kernelEvent(
  event: Protocol.StreamEvent,
  notebook_id: typeof Schemas.NotebookId.Type,
): Event | undefined {
  switch (event.event) {
    case "runtime":
      return Event.Runtime({ runtime: { ...event.data.runtime, notebook_id } });
    case "runtime.removed":
      return Event.RuntimeRemoved({ id: event.data.id });
    case "run":
      return Event.Run({ run: { ...event.data.run, notebook_id } });
    case "run.removed":
      return Event.RunRemoved({ id: event.data.id });
    case "execution":
      return Event.Execution({ execution: event.data.execution });
    case "execution.removed":
      return Event.ExecutionRemoved({ id: event.data.id });
    case "output":
      return Event.Output({ output: event.data.output });
    case "console":
      return Event.Console({ console: event.data.console });
    case "console.removed":
      return Event.ConsoleRemoved({ id: event.data.id });
    case "reset":
    case "notebook.removed":
      return Event.Reset();
    default:
      return undefined;
  }
}

/** Acquire the kernel for as long as the notebook connection's scope stays open. */
export const make: (
  options: Options,
) => Effect.Effect<
  Interface,
  Error,
  | Scope.Scope
  | ExtensionContext.Service
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fn("Kernel.make")(function* (options: Options) {
  const { client, closed } = yield* Launcher.start(options);
  const catalog = yield* client.Host.events({
    query: { kinds: "notebook" },
    headers: {},
  });
  const notebook = yield* catalog.pipe(
    Stream.takeWhile((e) => e.event !== "ready"),
    Stream.filterMap((e) =>
      e.event === "notebook"
        ? Result.succeed(e.data.notebook.id)
        : Result.failVoid,
    ),
    Stream.runHead,
  );
  if (Option.isNone(notebook))
    return yield* Effect.fail(
      new Error({ message: "The host did not open the notebook." }),
    );
  const params = { notebookId: notebook.value };
  const mutation = () => ({
    params,
    headers: { idempotencyKey: crypto.randomUUID() },
  });
  // The window notebook survives a replacement child. Expose its id on records
  // that leave this connection and address HTTP requests with the child's id.
  const owned = <
    A extends { readonly notebook_id: typeof Schemas.NotebookId.Type },
  >(
    record: A,
  ) => ({ ...record, notebook_id: options.notebookId });
  let kernelDocument = emptyDocument;
  let cursor: string | undefined;
  let observed: ConfirmedRevision | undefined;
  const declared = new Set<CellId>();

  const edits = yield* Queue.unbounded<CodeModeChange>();
  const frames = yield* SubscriptionRef.make(kernelDocument);
  const events = yield* Queue.unbounded<readonly Event[]>();
  // A snapshot or cursor replay becomes visible as one update at ready.
  let replay: Event[] = [];
  const read = Effect.gen(function* () {
    const hostEvents = yield* client.Notebook.events({
      params,
      headers: cursor === undefined ? {} : { cursor },
      query: {
        kinds: "notebook,document,cell,runtime,run,execution,output,console",
      },
    });
    yield* Stream.runForEach(hostEvents, (event) =>
      Effect.gen(function* () {
        const before = kernelDocument;
        kernelDocument = updateKernelDocument(kernelDocument, event);
        const record = kernelEvent(event, options.notebookId);
        if (record) {
          if (record._tag === "Reset") replay = [];
          if (kernelDocument.live) yield* Queue.offer(events, [record]);
          else replay.push(record);
        }
        if (event.event === "ready" && replay.length) {
          yield* Queue.offer(events, replay);
          replay = [];
        }
        const revision = Option.getOrUndefined(kernelDocument.confirmed);
        if (kernelDocument.live && revision && revision !== observed) {
          // Python created the cells that neither side has seen before.
          if (observed) {
            const created = new Map<CellId, LocalCell>();
            for (const id of revision.document.order) {
              if (HashMap.has(observed.cells, id) || declared.has(id)) continue;
              const { name, config, code } = HashMap.getUnsafe(
                revision.cells,
                id,
              );
              created.set(id, { id, name, config, code: code ?? "" });
            }
            if (created.size)
              yield* Queue.offer(edits, {
                order: revision.document.order,
                created,
              });
          }
          observed = revision;
        }
        if (kernelDocument !== before)
          yield* SubscriptionRef.set(frames, kernelDocument);
        cursor = event.event === "reset" ? undefined : event.id;
      }),
    );
  });
  yield* Effect.gen(function* () {
    while (!closed.aborted) {
      yield* read.pipe(
        Effect.catch((error) =>
          Effect.logDebug("Notebook stream disconnected", error),
        ),
      );
      if (closed.aborted) break;
      // Snapshot records have no cursor. A partial snapshot cannot be resumed.
      kernelDocument =
        cursor === undefined
          ? emptyDocument
          : { ...kernelDocument, live: false };
      if (cursor === undefined) replay = [Event.Reset()];
      yield* SubscriptionRef.set(frames, kernelDocument);
      yield* Effect.sleep("250 millis");
    }
    yield* Queue.offer(events, [Event.Exited()]);
    yield* SubscriptionRef.set(frames, { ...kernelDocument, live: false });
  }).pipe(Effect.forkScoped);

  const waitFor = <A>(select: (model: KernelDocument) => Option.Option<A>) =>
    SubscriptionRef.changes(frames).pipe(
      Stream.takeWhile(() => !closed.aborted),
      Stream.filterMap((model) =>
        model.live
          ? Result.fromOption(select(model), () => undefined)
          : Result.failVoid,
      ),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.timeout("60 seconds"),
      Effect.mapError(
        () =>
          new Error({
            message: closed.aborted
              ? "The notebook host stopped."
              : "The host did not report the requested notebook state.",
          }),
      ),
    );
  const waitForRevision = (version = 0) =>
    waitFor((model) =>
      Option.filter(
        model.confirmed,
        ({ document }) => document.version >= version,
      ),
    );
  const initial = yield* waitForRevision();
  // The editor owns the blank placeholder supplied by marimo at startup.
  const initialCells: LocalCell[] = [];
  for (const id of initial.document.order) {
    if (initial.document.version === 1) declared.add(id);
    else {
      const cell = HashMap.getUnsafe(initial.cells, id);
      initialCells.push({
        id,
        code: cell.code ?? "",
        name: cell.name,
        config: cell.config,
      });
    }
  }
  const waitForRuntime = Effect.fnUntraced(function* (
    runtime: typeof Schemas.Runtime.Type,
    until: "ready" | "ended",
  ) {
    if (runtime.state.status === until) return undefined;
    const { state } = yield* waitFor((model) =>
      Option.filter(
        model.runtime,
        (seen) =>
          seen.id === runtime.id &&
          (seen.state.status === until || seen.state.status === "ended"),
      ),
    );
    if (state.status === until) return undefined;
    return yield* Effect.fail(
      new Error({
        message:
          state.status === "ended" &&
          state.outcome.kind === "failed" &&
          state.outcome.message
            ? state.outcome.message
            : "The kernel stopped before it was ready.",
      }),
    );
  });
  const interrupt = Effect.gen(function* () {
    yield* client.Notebook.interrupt(mutation());
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.interrupt"));
  const restart = Effect.gen(function* () {
    const runtime = yield* client.Notebook.restart(mutation());
    yield* waitForRuntime(runtime, "ready");
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.restart"));
  const stop = Effect.gen(function* () {
    const runtime = yield* client.Notebook.stop(mutation());
    yield* waitForRuntime(runtime, "ended");
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.stop"));
  const cancel = Effect.fn("Kernel.cancel")(function* (
    runId: typeof Schemas.RunId.Type,
  ) {
    return owned(
      yield* client.Notebook.cancel({
        ...mutation(),
        params: { ...params, runId },
      }),
    );
  }, Effect.mapError(asError));
  const run = Effect.fn("Kernel.run")(function* (
    cells: readonly LocalCell[],
    targets: readonly CellId[],
  ) {
    // Reserve creates before writing. A late event or a lost receipt still belongs
    // to this declaration, and a later run can remove a cell the editor deleted.
    for (const cell of cells) declared.add(cell.id);
    const submit = Effect.fnUntraced(function* (version: number) {
      let confirmed = yield* waitForRevision(version);
      for (let writes = 0; ; writes++) {
        const previous = confirmed.document.order.map((id) => {
          const cell = HashMap.getUnsafe(confirmed.cells, id);
          return { ...cell, code: cell.code ?? "" };
        });
        const changes = planCellEdit(
          previous,
          cells,
          confirmed.document.order_etag,
          declared,
        );
        if (!changes.length) break;
        if (writes === 2)
          return yield* Effect.fail(
            new Error({
              message: "The notebook changed again while preparing the run.",
            }),
          );
        const receipt = yield* client.Notebook.edit({
          ...mutation(),
          payload: { changes },
        });
        confirmed = yield* waitForRevision(receipt.document.version);
      }
      declared.clear();
      for (const cell of cells) declared.add(cell.id);
      const runtime = yield* client.Notebook.start({
        ...mutation(),
        payload: {},
      });
      yield* waitForRuntime(runtime.body, "ready");
      // Every target is one of `cells`, which the host now holds.
      const requested = targets.map((id) => ({
        id,
        etag: HashMap.getUnsafe(confirmed.cells, id).etag,
      }));
      return owned(
        yield* client.Notebook.run({
          ...mutation(),
          payload: { cells: requested },
        }),
      );
    });
    return yield* submit(0).pipe(
      Effect.catchTag("PreconditionFailedProblem", (error) =>
        submit(error.document.version),
      ),
      Effect.mapError(asError),
    );
  });
  return {
    initialCells,
    run,
    cancel,
    interrupt,
    restart,
    stop,
    events: Stream.fromQueue(events),
    codeModeChanges: Stream.fromQueue(edits),
  };
}, Effect.mapError(asError));
