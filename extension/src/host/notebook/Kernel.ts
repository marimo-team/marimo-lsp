/**
 * Runs VS Code's notebook cells in the selected Python environment.
 *
 * @module
 *
 * VS Code owns the notebook. Before each run, the kernel waits for marimo
 * to confirm the editor's cell contents and order. Cells created in Python
 * flow back to the editor through `codeModeChanges`.
 */
import type { Document } from "@marimo-team/host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Deferred,
  Data,
  Effect,
  HashMap,
  Layer,
  Queue,
  Option,
  Result,
  Schedule,
  Schema,
  type Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as ExtensionContext from "../../platform/ExtensionContext.ts";
import type * as Environments from "../../python/Environments.ts";
import type * as WidgetHost from "../../widgets/Host.ts";
import type { WidgetEvent } from "../../widgets/Messages.ts";
import * as Launcher from "../Launcher.ts";
import { planCellEdit, LocalCell } from "./planCellEdit.ts";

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
  Widget: { widget: WidgetEvent };
  Reset: {};
  Exited: {};
}>;
export const Event = Data.taggedEnum<Event>();

export class Error extends Data.TaggedError("Kernel.Error")<{
  readonly message: string;
}> {}

export function asError(cause: unknown) {
  if (
    cause &&
    typeof cause === "object" &&
    "detail" in cause &&
    typeof cause.detail === "string"
  ) {
    return new Error({ message: cause.detail });
  }

  const message =
    cause instanceof globalThis.Error ? cause.message : String(cause);
  return new Error({ message });
}

type RunRequest = { code: string } | { targets: readonly CellId[] };

/** A Python runtime on one host connection. */
export interface Runtime {
  /** Completes on interruption, runtime replacement, or connection shutdown. */
  readonly ended: Effect.Effect<void>;
  /** Syncs the document, checks any caller precondition, then submits cells or scratch code. */
  readonly submit: (
    cells: readonly LocalCell[],
    request: RunRequest,
    isCurrent?: () => boolean,
  ) => Effect.Effect<Run, Error>;
}

/** Closing the owning scope stops this notebook's kernel. */
export interface Connection {
  /** Sends widget requests from renderers to this notebook's kernel. */
  readonly widgetClient: WidgetHost.Client;
  /** Starts or reuses the notebook's Python runtime. */
  readonly start: Effect.Effect<Runtime, Error>;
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

export interface Options {
  readonly notebookPath: string;
  readonly python: Environments.Command;
  /** The editor's id for the notebook, stamped on the runs and runtimes it sees. */
  readonly notebookId: typeof Schemas.NotebookId.Type;
}

/** Tracks the revision Python has confirmed for the kernel's next run. */
interface KernelDocument {
  readonly live: boolean;
  readonly runtime: Option.Option<typeof Schemas.Runtime.Type>;
  readonly staged: {
    readonly record: Option.Option<Document.Document["record"]>;
    readonly cells: Document.Document["cells"];
  };
  readonly confirmed: Option.Option<Document.Document>;
}

const emptyDocument: KernelDocument = {
  live: false,
  runtime: Option.none(),
  staged: { record: Option.none(), cells: HashMap.empty() },
  confirmed: Option.none(),
};

function confirmRevision(model: KernelDocument): KernelDocument {
  const { record, cells } = model.staged;
  return {
    ...model,
    confirmed: Option.map(record, (record) => ({ record, cells })),
  };
}

/** Stages cell records until `ready` closes a snapshot or `document` closes a live edit. */
function updateKernelDocument(
  model: KernelDocument,
  event: Launcher.StreamEvent,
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
        staged: { ...staged, record: Option.some(event.data.document) },
      };
      return model.live ? confirmRevision(next) : next;
    }
    default:
      return model;
  }
}

const kernelEvent = Effect.fnUntraced(function* (
  event: Launcher.StreamEvent,
  notebookId: typeof Schemas.NotebookId.Type,
  widgets: WidgetHost.Interface,
) {
  switch (event.event) {
    case "marimo": {
      const widget = yield* widgets.decodeEvent(event.data.marimo);
      return Option.isSome(widget)
        ? Event.Widget({ widget: widget.value })
        : undefined;
    }
    case "runtime":
      return Event.Runtime({
        runtime: { ...event.data.runtime, notebook_id: notebookId },
      });
    case "runtime.removed":
      return Event.RuntimeRemoved({ id: event.data.id });
    case "run":
      return Event.Run({ run: { ...event.data.run, notebook_id: notebookId } });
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
});

const connect = Effect.fnUntraced(function* (options: Options) {
  const { notebookId } = options;
  const host = yield* Launcher.start(options);
  const mutation = () => ({
    params: host.params,
    headers: { idempotencyKey: crypto.randomUUID() },
  });
  let kernelDocument = emptyDocument;
  let cursor: string | undefined;
  let observed: Document.Document | undefined;
  const declared = new Set<CellId>();

  const edits = yield* Queue.unbounded<CodeModeChange>();
  const frames = yield* SubscriptionRef.make(kernelDocument);
  const events = yield* Queue.unbounded<readonly Event[]>();
  // A snapshot or cursor replay becomes visible as one update at ready.
  let replay: Event[] = [];
  const read = Effect.gen(function* () {
    const hostEvents = yield* host.client.events({
      params: host.params,
      headers: cursor === undefined ? {} : { cursor },
      // Match marimo's frontend. A single widget message can carry base64
      // buffers larger than Effect's default 10 MiB event limit.
      sseOptions: { maxEventSize: Infinity },
      query: {
        kinds:
          "notebook,document,cell,runtime,run,execution,output,console,marimo",
      },
    });

    yield* Stream.runForEach(hostEvents, (event) =>
      Effect.gen(function* () {
        const before = kernelDocument;
        kernelDocument = updateKernelDocument(kernelDocument, event);

        const record = yield* kernelEvent(event, notebookId, host.widgets);
        if (record) {
          if (record._tag === "Reset") {
            replay = [];
          }
          if (kernelDocument.live) {
            yield* Queue.offer(events, [record]);
          } else {
            replay.push(record);
          }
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
            for (const id of revision.record.order) {
              if (HashMap.has(observed.cells, id) || declared.has(id)) {
                continue;
              }

              const cell = HashMap.get(revision.cells, id);
              if (Option.isNone(cell) || cell.value.id !== id) continue;

              const { code, name, config } = cell.value;
              if (code !== null) created.set(id, { id, code, name, config });
            }

            if (created.size) {
              yield* Queue.offer(edits, {
                order: revision.record.order,
                created,
              });
            }
          }
          observed = revision;
        }

        if (kernelDocument !== before) {
          yield* SubscriptionRef.set(frames, kernelDocument);
        }
        cursor = event.event === "reset" ? undefined : event.id;
      }),
    );
  });

  const hostExit = host.exitStatus.pipe(Effect.ignore({ log: true }));
  yield* Effect.gen(function* () {
    yield* read.pipe(
      Effect.catch((error) =>
        Effect.logDebug("Notebook stream disconnected", error),
      ),
    );

    // Snapshot records do not have a cursor, so a partial snapshot cannot be resumed.
    kernelDocument =
      cursor === undefined ? emptyDocument : { ...kernelDocument, live: false };
    if (cursor === undefined) {
      replay = [Event.Reset()];
    }
    yield* SubscriptionRef.set(frames, kernelDocument);
  }).pipe(
    // Space out reconnect attempts in case the stream keeps closing immediately.
    Effect.repeat(Schedule.spaced("250 millis")),
    Effect.raceFirst(hostExit),
    Effect.andThen(() =>
      SubscriptionRef.set(frames, { ...kernelDocument, live: false }),
    ),
    Effect.andThen(Queue.offer(events, [Event.Exited()])),
    Effect.forkScoped,
  );

  const waitFor = <A>(select: (model: KernelDocument) => Option.Option<A>) =>
    SubscriptionRef.changes(frames).pipe(
      Stream.interruptWhen(hostExit),
      Stream.filterMap((model) =>
        model.live
          ? Result.fromOption(select(model), () => undefined)
          : Result.failVoid,
      ),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.timeout("60 seconds"),
      Effect.mapError(
        (cause) =>
          new Error({
            message:
              cause._tag === "TimeoutError"
                ? "The host did not report the requested notebook state."
                : "The notebook host stopped.",
          }),
      ),
    );
  const waitForRevision = (version = 0) =>
    waitFor((model) =>
      Option.filter(model.confirmed, ({ record }) => record.version >= version),
    );
  const initial = yield* waitForRevision();
  // The editor owns the blank placeholder supplied by marimo at startup.
  for (const id of initial.record.order) {
    declared.add(id);
  }

  const waitForRuntime = Effect.fnUntraced(function* (
    runtime: typeof Schemas.Runtime.Type,
    until: "ready" | "ended",
  ) {
    if (until === "ended" && runtime.state.status === "ended") {
      return undefined;
    }

    const { state } = yield* waitFor((model) =>
      Option.filter(
        model.runtime,
        (seen) =>
          seen.id === runtime.id &&
          (seen.state.status === until || seen.state.status === "ended"),
      ),
    );
    if (state.status === until) {
      return undefined;
    }

    if (
      state.status === "ended" &&
      state.outcome.kind === "failed" &&
      state.outcome.message
    ) {
      return yield* new Error({ message: state.outcome.message });
    }

    return yield* new Error({
      message: "The kernel stopped before it was ready.",
    });
  });

  // Interrupt can leave the same Python process running. End outstanding
  // work even when the host won't publish a new runtime ID.
  let interrupted = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(interrupted, undefined));

  const invalidate = Effect.gen(function* () {
    const previous = interrupted;
    interrupted = yield* Deferred.make<void>();
    yield* Deferred.succeed(previous, undefined);
  });

  const interrupt = Effect.gen(function* () {
    yield* invalidate;
    yield* host.client.interrupt(mutation());
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.interrupt"));

  const restart = Effect.gen(function* () {
    yield* invalidate;
    const runtime = yield* host.client.restart(mutation());
    yield* waitForRuntime(runtime, "ready");
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.restart"));

  const stop = Effect.gen(function* () {
    yield* invalidate;
    const runtime = yield* host.client.stop(mutation());
    yield* waitForRuntime(runtime, "ended");
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.stop"));

  const cancel = Effect.fn("Kernel.cancel")(function* (
    runId: typeof Schemas.RunId.Type,
  ) {
    const run = yield* host.client.cancel({
      ...mutation(),
      params: { ...host.params, runId },
    });
    return { ...run, notebook_id: notebookId };
  }, Effect.mapError(asError));

  const sync = Effect.fnUntraced(function* (
    cells: readonly LocalCell[],
    version: number,
  ) {
    // Reserve creates before writing. A late event or a lost receipt still belongs
    // to this declaration, and a later run can remove a cell the editor deleted.
    for (const cell of cells) {
      declared.add(cell.id);
    }

    let confirmed = yield* waitForRevision(version);
    for (let writes = 0; ; writes++) {
      for (const id of confirmed.record.order) {
        const cell = Option.getOrUndefined(HashMap.get(confirmed.cells, id));
        if (cell?.id !== id) {
          return yield* new Error({
            message: `The kernel did not provide a record for cell ${id}.`,
          });
        }
        if (cell.code === null) {
          return yield* new Error({
            message: `The kernel did not provide the source for cell ${id}.`,
          });
        }
      }

      const changes = planCellEdit(confirmed, cells, declared);
      if (!changes.length) {
        break;
      }
      if (writes === 2) {
        return yield* new Error({
          message: "The notebook changed again while preparing the run.",
        });
      }

      const receipt = yield* host.client.edit({
        ...mutation(),
        payload: { changes },
      });
      confirmed = yield* waitForRevision(receipt.document.version);
    }

    declared.clear();
    for (const cell of cells) {
      declared.add(cell.id);
    }

    return confirmed;
  });

  const start = Effect.gen(function* () {
    const response = yield* host.client.start({ ...mutation(), payload: {} });
    const runtime = response.body;
    yield* waitForRuntime(runtime, "ready");

    const cancellation = interrupted;
    const isCurrentRuntime = (model: KernelDocument) =>
      Option.exists(
        model.runtime,
        (current) =>
          current.id === runtime.id && current.state.status === "ready",
      );

    const ended = SubscriptionRef.changes(frames).pipe(
      Stream.filter((model) => model.live && !isCurrentRuntime(model)),
      Stream.runHead,
      Effect.raceFirst(hostExit),
      Effect.raceFirst(Deferred.await(cancellation)),
      Effect.asVoid,
    );

    const submit = Effect.fn("Kernel.submit")(function* (
      cells: readonly LocalCell[],
      request: RunRequest,
      isCurrent?: () => boolean,
    ) {
      if (
        Deferred.isDoneUnsafe(cancellation) ||
        (kernelDocument.live && !isCurrentRuntime(kernelDocument))
      ) {
        return yield* new Error({
          message: "The kernel is no longer current.",
        });
      }

      const syncAndSubmit = Effect.fnUntraced(function* (version: number) {
        const confirmed = yield* sync(cells, version);
        if (
          Deferred.isDoneUnsafe(cancellation) ||
          !kernelDocument.live ||
          !isCurrentRuntime(kernelDocument) ||
          (isCurrent && !isCurrent())
        ) {
          return yield* new Error({
            message:
              "The notebook or kernel changed before submission. Try again.",
          });
        }

        let run: Run;
        if ("code" in request) {
          run = yield* host.client.execute({ ...mutation(), payload: request });
        } else {
          const targets = request.targets.map((id) => ({
            id,
            etag: HashMap.getUnsafe(confirmed.cells, id).etag,
          }));
          run = yield* host.client.run({
            ...mutation(),
            payload: { cells: targets },
          });
        }

        if (run.runtime_id !== runtime.id) {
          return yield* new Error({
            message: "The kernel restarted during submission.",
          });
        }

        return { ...run, notebook_id: notebookId };
      });

      return yield* syncAndSubmit(0).pipe(
        Effect.catchTag("PreconditionFailedProblem", (error) =>
          syncAndSubmit(error.document.version),
        ),
        Effect.mapError(asError),
      );
    });

    return { ended, submit } satisfies Runtime;
  }).pipe(Effect.mapError(asError), Effect.withSpan("Kernel.start"));

  return {
    widgetClient: host.widgets.client,
    start,
    cancel,
    interrupt,
    restart,
    stop,
    events: Stream.fromQueue(events),
    codeModeChanges: Stream.fromQueue(edits),
  };
}, Effect.mapError(asError));

/** Opens a Python kernel in the caller's connection scope. */
export interface Interface {
  readonly open: (
    options: Options,
  ) => Effect.Effect<Connection, Error, Scope.Scope>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Kernel",
) {}

/** Shares the host dependencies across notebooks while each connection owns its process. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const extension = yield* ExtensionContext.Service;
    const http = yield* HttpClient.HttpClient;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const open = Effect.fn("Kernel.open")((options: Options) =>
      connect(options).pipe(
        Effect.provideService(ExtensionContext.Service, extension),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );

    return Service.of({ open });
  }),
);
