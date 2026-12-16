/**
 * Shares a notebook's kernel, widgets and execution results across local clients.
 * @module
 *
 * Use `Session.Service` to run an accepted revision. Use `Notebook.Client`
 * to edit the document or follow its records without starting Python.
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
  Schedule,
  SubscriptionRef,
  Layer,
  ScopedCache,
} from "effect";
import { SecureRandom } from "effect/crypto";

import * as Activity from "./Activity.ts";
import * as Kernel from "./Kernel.ts";
import * as Notebook from "./Notebook.ts";
import * as Journal from "./Notebook/Journal.ts";
import type { Client as WidgetClient, WidgetEvent } from "./Widgets.ts";
import * as WidgetState from "./WidgetState.ts";

export { ExecutionResult, canRetainResult } from "./Activity.ts";

/** A snapshot of the activity shared by all clients of a notebook. */
export interface State {
  /** The most recent runtime reported by the connected kernel, if any. */
  readonly runtime: Option.Option<typeof S.Runtime.Type>;
  /** The widget models, values and messages available to new subscribers. */
  readonly widgets: WidgetState.State;
  /** A queued rerun can appear alongside the cell's previous output. */
  readonly results: HashMap.HashMap<typeof S.CellId.Type, readonly Activity.ExecutionResult[]>;
}

type NotebookId = typeof S.NotebookId.Type;

/** Sends widget requests and receives updates for one client. */
export interface Widgets extends WidgetClient<Kernel.Error> {
  /**
   * Captures the current widgets and buffers subsequent events in the caller's scope.
   *
   * Subscribe before sending a request that returns its result through the stream.
   * Closing the scope releases the subscription.
   */
  readonly subscribe: Effect.Effect<Stream.Stream<WidgetEvent>, never, Scope.Scope>;
}

/** The current state of a run and the executions the host still retains. */
export interface RunSnapshot {
  readonly state: typeof S.Run.Type.state;
  /**
   * The run's executions, including those triggered by reactive updates.
   *
   * Use execution IDs to match results across snapshots.
   */
  readonly executions: readonly Activity.ExecutionResult[];
}

/**
 * Follows a run through its final snapshot, including Python errors and cancellation.
 *
 * The stream fails if the runtime ends or is interrupted before completion,
 * or if the host no longer retains the run.
 */
export type RunChanges = Stream.Stream<RunSnapshot, Kernel.Error>;

/** A submission accepted by the kernel. Keep the receipt to cancel the run. */
export interface Run {
  readonly receipt: typeof S.Run.Type;
  readonly changes: RunChanges;
}

const makeActivity = Effect.fnUntraced(function* (notebookId: NotebookId) {
  const journal = yield* Journal.Service;
  const write = yield* journal.makeWriter(notebookId);
  const client = yield* Notebook.Client;
  let initial = Activity.empty;
  yield* client.Events({ id: notebookId, kinds: ["execution", "output", "console"] }).pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.runForEach((event) =>
      Effect.sync(() => {
        let record: Kernel.Event;
        switch (event.event) {
          case "execution":
            record = Kernel.Event.Execution(event.data);
            break;
          case "output":
            record = Kernel.Event.Output(event.data);
            break;
          case "console":
            record = Kernel.Event.Console(event.data);
            break;
          default:
            return;
        }
        initial = Activity.apply(initial, record, undefined, () => {});
      }),
    ),
    Effect.mapError(Kernel.asError),
  );
  // Loaded records belong to a previous runtime. Keep its completed results
  // without treating that runtime as connected.
  const state = yield* SubscriptionRef.make(
    Activity.apply(initial, Kernel.Event.Exited(), undefined, () => {}),
  );

  function commit(transition: (model: Activity.Model) => Activity.Model) {
    return SubscriptionRef.updateSomeEffect(state, (model) => {
      const next = transition(model);
      if (next === model) return Effect.succeed(Option.none<Activity.Model>());
      if (
        next.recordsByExecution === model.recordsByExecution &&
        next.retained === model.retained &&
        next.runs === model.runs &&
        next.runtime === model.runtime &&
        next.results === model.results
      )
        return Effect.succeed(Option.some(next));
      return Activity.persist(write, model, next).pipe(Effect.as(Option.some(next)));
    }).pipe(Effect.uninterruptible);
  }

  // Another client can delete a cell while no editor is open. Drop
  // its display state, but keep in-flight executions available to run readers.
  yield* client.Events({ id: notebookId, kinds: ["document"] }).pipe(
    Stream.repeat(Schedule.forever),
    Stream.filter((event) => event.event === "document"),
    Stream.map((event) => event.data.document),
    Stream.changesWith((before, after) => before.order_etag === after.order_etag),
    Stream.runForEach(({ order }) =>
      commit((model) => {
        const present = new Set(order);
        const removed = Array.from(HashMap.keys(model.results)).filter((id) => !present.has(id));
        if (!removed.length) return model;
        return {
          ...model,
          results: HashMap.removeMany(model.results, removed),
          retained: HashMap.removeMany(model.retained, removed),
        };
      }),
    ),
    Effect.ignore({ log: true }),
    Effect.forkScoped,
  );

  // Widget events are published inside `commit`, so a subscriber that reads the
  // snapshot under the same lock never misses or repeats an event.
  const widgetEvents = yield* PubSub.unbounded<{
    event: WidgetEvent;
    sender: object | undefined;
  }>();

  function publish(event: WidgetEvent, sender?: object) {
    PubSub.publishUnsafe(widgetEvents, { event, sender });
  }

  const watchWidgets = (sender: object) =>
    state.semaphore.withPermit(
      Effect.gen(function* () {
        const live = yield* PubSub.subscribe(widgetEvents);
        const { widgets } = SubscriptionRef.getUnsafe(state);
        return Stream.concat(
          Stream.fromIterable(WidgetState.snapshot(widgets)),
          Stream.fromSubscription(live).pipe(
            Stream.filter((message) => message.sender !== sender),
            Stream.map(({ event }) => event),
          ),
        );
      }),
    );

  // Publish client edits to other subscribers before Python can respond.
  // Python does not echo the original edit.
  const applyWidgetEdits = (sender: object, events: readonly WidgetEvent[]) =>
    commit((model) => ({
      ...model,
      widgets: events.reduce((widgets, event) => {
        publish(event, sender);
        return WidgetState.apply(widgets, event);
      }, model.widgets),
    }));

  const applyKernelEvents = (batch: readonly Kernel.Event[], controllerId?: string) =>
    commit((model) =>
      batch.reduce((next, event) => Activity.apply(next, event, controllerId, publish), model),
    );

  const changes = SubscriptionRef.changes(state);

  const followRun = Effect.fnUntraced(function* (
    receipt: typeof S.Run.Type,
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
            message: "The kernel stopped or was interrupted before the run finished.",
          }),
      ),
    );

    const updates = changes.pipe(
      Stream.mapEffect((model) => {
        const run = HashMap.get(model.runs, receipt.id);
        if (Option.isNone(run)) {
          return Effect.fail(new Kernel.Error({ message: "This run is no longer available." }));
        }

        const executions: Activity.ExecutionResult[] = [];
        for (const entry of HashMap.values(model.recordsByExecution)) {
          if (Activity.hasExecution(entry) && entry.execution.run_id === receipt.id) {
            executions.push(entry);
          }
        }

        return Effect.succeed({ state: run.value.state, executions });
      }),
      Stream.changes,
      Stream.takeUntil((snapshot) => snapshot.state.status === "completed"),
      Stream.interruptWhen(interrupted),
    );

    return { receipt, changes: updates };
  });

  return {
    current: SubscriptionRef.get(state),
    changes,
    followRun,
    applyWidgetEdits,
    watchWidgets,
    releaseKernel: applyKernelEvents([Kernel.Event.Exited()]),
    applyKernelEvents,
  };
});

/**
 * Identifies the kernel connection to use for a run.
 *
 * Changing any field opens a replacement connection. Completed results from
 * the previous connection stay available until the cell runs again or is removed.
 */
export interface RunTarget {
  readonly python: Kernel.Options["python"];
  /** Local path used to launch Python for this notebook. */
  readonly notebookPath: string;
  /** Identifies the controller that should display the results, when applicable. */
  readonly controllerId?: string;
}

/** Submits work to the runtime selected by {@link Handle.withRuntime}. */
export interface Runtime {
  /**
   * Runs cells or scratch code against an accepted document.
   *
   * Pass the `document.etag` from the revision you read. If another edit has
   * superseded it, read the latest revision before trying again. Use `isCurrent`
   * to check a client condition, such as the selected kernel, just before submission.
   */
  readonly submit: (
    expectedEtag: typeof S.Etag.Type,
    request: Kernel.RunRequest,
    isCurrent?: () => boolean,
  ) => Effect.Effect<Run, Kernel.Error>;
}

/** Provides access to one notebook for the lifetime of the host. */
export interface Handle {
  /** Emits the current state and subsequent updates until the host closes. */
  readonly changes: Stream.Stream<State>;
  /**
   * Starts or reuses a runtime and scopes the callback to that runtime.
   *
   * Interrupting or replacing the runtime interrupts the callback. Returning
   * from the callback leaves submitted runs active. You can return a {@link Run}
   * and follow its changes later.
   */
  readonly withRuntime: <A, E, R>(
    target: RunTarget,
    use: (runtime: Runtime) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | Kernel.Error, Exclude<R, Scope.Scope>>;
  /** Cancels a run by receipt. Receipts from other runtimes are rejected. */
  readonly cancel: (receipt: typeof S.Run.Type) => Effect.Effect<typeof S.Run.Type, Kernel.Error>;
  /** Interrupts work on the connected kernel, if any. */
  readonly interrupt: Effect.Effect<void, Kernel.Error>;
  /** Restarts the connected kernel and waits for it to become ready. */
  readonly restart: Effect.Effect<void, Kernel.Error>;
  /** Stops the runtime while keeping the notebook and its completed results available. */
  readonly stop: Effect.Effect<void, Kernel.Error>;
  /** Use a stable object per client to exclude its own widget edits from its stream. */
  readonly widgets: (sender: object) => Widgets;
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

const make = Effect.fnUntraced(function* (notebookId: NotebookId) {
  const client = yield* Notebook.Client;
  const readRevision = Notebook.getRevision(client, notebookId).pipe(
    Effect.mapError(Kernel.asError),
  );
  const scope = yield* Effect.scope;
  const kernels = yield* Kernel.Service;
  const closed = yield* Deferred.make<void>();

  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));

  const connectionState = yield* Ref.make<ConnectionState>(ConnectionState.Empty());

  const activity = yield* makeActivity(notebookId);
  const lock = yield* Semaphore.make(1);

  /** Serializes kernel operations and interrupts them when the host closes. */
  const whileOpen = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(
      lock.withPermit(effect),
      Deferred.await(closed).pipe(Effect.andThen(Effect.interrupt)),
    );

  const disconnect = Effect.gen(function* () {
    const previous = yield* Ref.getAndSet(connectionState, ConnectionState.Empty());
    if (previous._tag === "Empty") {
      return;
    }
    yield* activity.releaseKernel;
    yield* Scope.close(previous.connection.scope, Exit.void);
  });

  // Python can insert cells after the last client detaches. Work backwards
  // to place each new cell before the next one still present in the host.
  const insertKernelCells = Effect.fnUntraced(
    function* ({ order, created }: Kernel.CellInsertion) {
      const { document } = yield* readRevision;
      const merged = [...document.order];
      const changes: Array<typeof S.Change.Type> = [];
      let index = merged.length;
      for (const id of order.toReversed()) {
        const position = merged.indexOf(id);
        if (position !== -1) {
          index = position;
          continue;
        }
        const cell = created.get(id);
        if (!cell) continue;
        changes.push({ kind: "create_cell", cell });
        merged.splice(index, 0, id);
      }
      if (!changes.length) return;
      changes.push({ kind: "set_order", order: merged, base_etag: document.order_etag });
      yield* client.Edit({ id: notebookId, changes, key: SecureRandom.uuidV4Unsafe() });
    },
    Effect.retry({
      // An editor can reorder cells between the snapshot and the insertion.
      while: (error) => error._tag === "PreconditionFailedProblem",
      times: 2,
    }),
  );

  const openConnection = Effect.fnUntraced(function* (child: Scope.Closeable, target: RunTarget) {
    const kernel = yield* kernels
      .open({
        notebookId,
        python: target.python,
        notebookPath: target.notebookPath,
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
          const previous = yield* Ref.getAndUpdate(connectionState, (current) =>
            current === live && batch.some(Kernel.Event.$is("Exited"))
              ? ConnectionState.Exited({ connection })
              : current,
          );
          if (previous === live) {
            yield* activity.applyKernelEvents(batch, target.controllerId);
          }
        }),
      ),
      Effect.forkIn(child),
    );
    yield* kernel.cellInsertions.pipe(
      Stream.runForEach((change) =>
        lock
          .withPermit(insertKernelCells(change))
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not accept cells created by Python").pipe(
                Effect.annotateLogs({ notebookId, error }),
              ),
            ),
          ),
      ),
      Effect.forkIn(child),
    );
    return kernel;
  });

  const connect = Effect.fnUntraced(function* (target: RunTarget) {
    const current = yield* Ref.get(connectionState);
    if (current._tag === "Live" && Equal.equals(current.connection.target, target)) {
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

  const withRuntime = Effect.fn("Session.withRuntime")(function* <A, E, R>(
    target: RunTarget,
    use: (runtime: Runtime) => Effect.Effect<A, E, R>,
  ) {
    // Only startup and submission need the lock. The callback can wait for
    // output or user input while the notebook handles interrupts and restarts.
    const runtime = yield* connect(target).pipe(
      Effect.flatMap((connection) => connection.start),
      whileOpen,
    );

    const submit = Effect.fn("Session.submit")(function* (
      expectedEtag: typeof S.Etag.Type,
      request: Kernel.RunRequest,
      isCurrent?: () => boolean,
    ) {
      const accepted = yield* readRevision;
      if (
        accepted.document.etag !== expectedEtag ||
        ("targets" in request &&
          request.targets.some((id) => !accepted.document.order.includes(id)))
      ) {
        return yield* new Kernel.Error({
          message: "The notebook changed before submission. Try again.",
        });
      }
      const receipt = yield* runtime.submit(accepted.cells, request, isCurrent);
      return yield* activity.followRun(receipt, runtime.ended);
    }, whileOpen);

    return yield* use({ submit }).pipe(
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

  const cancel = Effect.fn("Session.cancel")(function* (run: typeof S.Run.Type) {
    const current = yield* Ref.get(connectionState);
    if (
      current._tag !== "Live" ||
      notebookId !== run.notebook_id ||
      !Option.exists((yield* activity.current).runtime, ({ id }) => id === run.runtime_id)
    ) {
      return yield* Effect.fail(
        new Kernel.Error({
          message: "This run does not belong to the notebook's current runtime.",
        }),
      );
    }

    return yield* current.connection.kernel.cancel(run.id);
  }, whileOpen);

  const changes = activity.changes.pipe(Stream.interruptWhen(Deferred.await(closed)));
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
    widgets: (sender: object): Widgets => ({
      setUIElementValues: Effect.fn("Session.setUIElementValues")(function* (payload) {
        const client = yield* widgetClient;

        yield* activity.applyWidgetEdits(
          sender,
          payload.objectIds.map((elementId, i) => ({
            _tag: "ElementValueChanged",
            elementId,
            value: payload.values[i],
          })),
        );

        yield* client.setUIElementValues(payload);
      }, Effect.mapError(Kernel.asError)),
      sendModelValue: Effect.fn("Session.sendModelValue")(function* (payload) {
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

          yield* activity.applyWidgetEdits(sender, [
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
      invokeFunction: Effect.fn("Session.invokeFunction")(function* (payload) {
        const client = yield* widgetClient;
        yield* client.invokeFunction(payload);
      }, Effect.mapError(Kernel.asError)),
      subscribe: activity
        .watchWidgets(sender)
        .pipe(Effect.map(Stream.interruptWhen(Deferred.await(closed)))),
    }),
    changes,
  } satisfies Handle;
});

/** Looks up sessions by the notebook ID from the catalog. */
export interface Interface {
  /** Loads the notebook on first access. Python starts only when a client calls `withRuntime`. */
  readonly get: (id: NotebookId) => Effect.Effect<Handle, Kernel.Error>;
}

/**
 * Shares one {@link Handle} per notebook across all clients of this host.
 *
 * @example
 * ```ts
 * import { Notebook, Session } from "@marimo-team/host";
 * import type * as Schemas from "@marimo-team/host-protocol/Schemas";
 * import { Effect, Stream } from "effect";
 *
 * const runFirstCell = (
 *   id: typeof Schemas.NotebookId.Type,
 *   target: Session.RunTarget,
 * ) => Effect.gen(function* () {
 *   const notebooks = yield* Notebook.Client;
 *   const sessions = yield* Session.Service;
 *   const session = yield* sessions.get(id);
 *   const revision = yield* Notebook.getRevision(notebooks, id);
 *   const [first] = revision.cells;
 *   if (!first) return undefined;
 *   const run = yield* session.withRuntime(target, (runtime) =>
 *     runtime.submit(revision.document.etag, { targets: [first.id] }),
 *   );
 *   return yield* Stream.runLast(run.changes).pipe(Effect.flatMap(Effect.fromOption));
 * });
 * ```
 */
export class Service extends Context.Service<Service, Interface>()("@marimo/host/Session") {}

/**
 * Owns kernel connections until the layer closes.
 *
 * Provide `Notebook.layer` and a `Kernel.Service` implementation. Share the
 * same notebook layer with editors so runs see the revisions they submit.
 */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: make,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Infinity : 0),
    });
    const get = Effect.fn("Session.get")(function* (id: NotebookId) {
      return yield* ScopedCache.get(sessions, id);
    });
    return Service.of({ get });
  }),
);
