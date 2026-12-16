/**
 * Synchronizes the accepted notebook revision with the private Python kernel.
 * @module
 *
 * Python assigns its own versions and etags. Wait for its event stream to
 * confirm each edit before using those etags to run cells. A stale etag
 * triggers one retry against the newer Python revision.
 */
import { Kernel } from "@marimo-team/host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Deferred,
  Effect,
  HashMap,
  Layer,
  Queue,
  Option,
  Result,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as ExtensionContext from "../../platform/ExtensionContext.ts";
import type * as WidgetHost from "../../widgets/Host.ts";
import * as Launcher from "../Launcher.ts";
import { planCellEdit } from "./planCellEdit.ts";

type CellId = typeof Schemas.CellId.Type;
type Run = typeof Schemas.Run.Type;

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
        staged: { ...staged, document: Option.some(event.data.document) },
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
        ? Kernel.Event.Widget({ widget: widget.value })
        : undefined;
    }
    case "runtime":
      return Kernel.Event.Runtime({
        runtime: { ...event.data.runtime, notebook_id: notebookId },
      });
    case "runtime.removed":
      return Kernel.Event.RuntimeRemoved({ id: event.data.id });
    case "run":
      return Kernel.Event.Run({
        run: { ...event.data.run, notebook_id: notebookId },
      });
    case "run.removed":
      return Kernel.Event.RunRemoved({ id: event.data.id });
    case "execution":
      return Kernel.Event.Execution({ execution: event.data.execution });
    case "execution.removed":
      return Kernel.Event.ExecutionRemoved({ id: event.data.id });
    case "output":
      return Kernel.Event.Output({ output: event.data.output });
    case "console":
      return Kernel.Event.Console({ console: event.data.console });
    case "console.removed":
      return Kernel.Event.ConsoleRemoved({ id: event.data.id });
    case "reset":
    case "notebook.removed":
      return Kernel.Event.Reset();
    default:
      return undefined;
  }
});

const connect = Effect.fnUntraced(function* (options: Kernel.Options) {
  const { notebookId } = options;
  const host = yield* Launcher.start(options);
  const mutation = () => ({
    params: host.params,
    headers: { idempotencyKey: crypto.randomUUID() },
  });
  let kernelDocument = emptyDocument;
  let cursor: string | undefined;
  let lastRevision: ConfirmedRevision | undefined;
  const declaredIds = new Set<CellId>();
  const codeFingerprints = new Map<
    CellId,
    {
      python: typeof Schemas.CodeFingerprint.Type;
      host: typeof Schemas.CodeFingerprint.Type;
    }
  >();

  const cellInsertions = yield* Queue.unbounded<Kernel.CellInsertion>();
  const frames = yield* SubscriptionRef.make(kernelDocument);
  const events = yield* Queue.unbounded<readonly Kernel.Event[]>();
  // A snapshot or cursor replay becomes visible as one update at ready.
  let replay: Kernel.Event[] = [];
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

        let record = yield* kernelEvent(event, notebookId, host.widgets);
        if (record?._tag === "Execution" && record.execution.cell_id !== null) {
          const { execution } = record;
          const pair = codeFingerprints.get(record.execution.cell_id);
          if (pair && pair.python === execution.code_fingerprint) {
            record = Kernel.Event.Execution({
              execution: { ...execution, code_fingerprint: pair.host },
            });
          }
        }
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
        if (kernelDocument.live && revision && revision !== lastRevision) {
          // Python created the cells that neither side has seen before.
          if (lastRevision) {
            const created = new Map<CellId, Kernel.CellInput>();
            for (const id of revision.document.order) {
              if (HashMap.has(lastRevision.cells, id) || declaredIds.has(id)) {
                continue;
              }

              const { name, config, code } = HashMap.getUnsafe(
                revision.cells,
                id,
              );
              created.set(id, { id, name, config, code: code ?? "" });
            }

            if (created.size) {
              yield* Queue.offer(cellInsertions, {
                order: revision.document.order,
                created,
              });
            }
          }
          lastRevision = revision;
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
      replay = [Kernel.Event.Reset()];
    }
    yield* SubscriptionRef.set(frames, kernelDocument);
  }).pipe(
    // Space out reconnect attempts in case the stream keeps closing immediately.
    Effect.repeat(Schedule.spaced("250 millis")),
    Effect.raceFirst(hostExit),
    Effect.andThen(() =>
      SubscriptionRef.set(frames, { ...kernelDocument, live: false }),
    ),
    Effect.andThen(Queue.offer(events, [Kernel.Event.Exited()])),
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
          new Kernel.Error({
            message:
              cause._tag === "TimeoutError"
                ? "The host did not report the requested notebook state."
                : "The notebook host stopped.",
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
  // The first synchronization can replace Python's blank startup cell.
  for (const id of initial.document.order) {
    declaredIds.add(id);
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
      return yield* new Kernel.Error({ message: state.outcome.message });
    }

    return yield* new Kernel.Error({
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
  }).pipe(Effect.mapError(Kernel.asError), Effect.withSpan("Kernel.interrupt"));

  const restart = Effect.gen(function* () {
    yield* invalidate;
    const runtime = yield* host.client.restart(mutation());
    yield* waitForRuntime(runtime, "ready");
  }).pipe(Effect.mapError(Kernel.asError), Effect.withSpan("Kernel.restart"));

  const stop = Effect.gen(function* () {
    yield* invalidate;
    const runtime = yield* host.client.stop(mutation());
    yield* waitForRuntime(runtime, "ended");
  }).pipe(Effect.mapError(Kernel.asError), Effect.withSpan("Kernel.stop"));

  const cancel = Effect.fn("Kernel.cancel")(function* (
    runId: typeof Schemas.RunId.Type,
  ) {
    const run = yield* host.client.cancel({
      ...mutation(),
      params: { ...host.params, runId },
    });
    return { ...run, notebook_id: notebookId };
  }, Effect.mapError(Kernel.asError));

  const syncCells = Effect.fnUntraced(function* (
    cells: readonly Kernel.CellInput[],
    version: number,
  ) {
    // Record IDs before sending the edit. Its events can arrive before the
    // reply, and those cells must never look like new insertions from Python.
    for (const cell of cells) {
      declaredIds.add(cell.id);
    }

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
        declaredIds,
      );
      if (!changes.length) {
        break;
      }
      if (writes === 2) {
        return yield* new Kernel.Error({
          message: "The notebook changed again while preparing the run.",
        });
      }

      const receipt = yield* host.client.edit({
        ...mutation(),
        payload: { changes },
      });
      confirmed = yield* waitForRevision(receipt.document.version);
    }

    declaredIds.clear();
    for (const cell of cells) {
      declaredIds.add(cell.id);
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
      cells: readonly Kernel.CellInput[],
      request: Kernel.RunRequest,
      isCurrent?: () => boolean,
    ) {
      if (
        Deferred.isDoneUnsafe(cancellation) ||
        (kernelDocument.live && !isCurrentRuntime(kernelDocument))
      ) {
        return yield* new Kernel.Error({
          message: "The kernel is no longer current.",
        });
      }

      const syncAndSubmit = Effect.fnUntraced(function* (version: number) {
        const confirmed = yield* syncCells(cells, version);
        if (
          Deferred.isDoneUnsafe(cancellation) ||
          !kernelDocument.live ||
          !isCurrentRuntime(kernelDocument) ||
          (isCurrent && !isCurrent())
        ) {
          return yield* new Kernel.Error({
            message:
              "The notebook or kernel changed before submission. Try again.",
          });
        }

        // Python hashes the syntax tree while the host hashes source text.
        // Pair the two only after Python confirms the source for this run.
        codeFingerprints.clear();
        for (const cell of cells) {
          if (cell.code_fingerprint) {
            const python = HashMap.getUnsafe(confirmed.cells, cell.id);
            codeFingerprints.set(cell.id, {
              python: python.code_fingerprint,
              host: cell.code_fingerprint,
            });
          }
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
          return yield* new Kernel.Error({
            message: "The kernel restarted during submission.",
          });
        }

        return { ...run, notebook_id: notebookId };
      });

      return yield* syncAndSubmit(0).pipe(
        Effect.catchTag("PreconditionFailedProblem", (error) =>
          syncAndSubmit(error.document.version),
        ),
        Effect.mapError(Kernel.asError),
      );
    });

    return { ended, submit } satisfies Kernel.Runtime;
  }).pipe(Effect.mapError(Kernel.asError), Effect.withSpan("Kernel.start"));

  return {
    widgetClient: host.widgets.client,
    start,
    cancel,
    interrupt,
    restart,
    stop,
    events: Stream.fromQueue(events),
    cellInsertions: Stream.fromQueue(cellInsertions),
  };
}, Effect.mapError(Kernel.asError));

/** Shares the host dependencies across notebooks while each connection owns its process. */
export const layer = Layer.effect(
  Kernel.Service,
  Effect.gen(function* () {
    const extension = yield* ExtensionContext.Service;
    const http = yield* HttpClient.HttpClient;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const open = Effect.fn("Kernel.open")((options: Kernel.Options) =>
      connect(options).pipe(
        Effect.provideService(ExtensionContext.Service, extension),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );

    return Kernel.Service.of({ open });
  }),
);
