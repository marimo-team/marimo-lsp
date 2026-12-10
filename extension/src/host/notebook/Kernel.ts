/** Runs an editor declaration in a scoped Python child. One host stream supplies
 * confirmed revisions for writes, runtime-created cells for the editor, and
 * execution events. A reconnect delivers its replay as one batch at ready.
 */
import type * as Protocol from "@marimo-team/host-protocol/Notebook";
import * as S from "@marimo-team/host-protocol/Schemas";
import {
  Data,
  Effect,
  HashMap,
  Queue,
  Option,
  Result,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";

import {
  planCellEdit,
  LocalCell,
  type DeclaredCell,
} from "../../binding/notebook/planCellEdit.ts";
import * as Launcher from "../Launcher.ts";
import * as Document from "./Document.ts";

type CellId = typeof S.CellId.Type;

export const CodeModeChange = Schema.Struct({
  order: Schema.Array(S.CellId),
  created: Schema.ReadonlyMap(S.CellId, LocalCell),
});
export type CodeModeChange = typeof CodeModeChange.Type;

export type Event = Data.TaggedEnum<{
  Runtime: { runtime: typeof S.Runtime.Type };
  RuntimeRemoved: { id: typeof S.RuntimeId.Type };
  Run: { run: typeof S.Run.Type };
  RunRemoved: { id: typeof S.RunId.Type };
  Execution: { execution: typeof S.Execution.Type };
  ExecutionRemoved: { id: typeof S.ExecutionId.Type };
  Output: { output: typeof S.Output.Type };
  Console: { console: typeof S.Console.Type };
  ConsoleRemoved: { id: typeof S.ItemId.Type };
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

function kernelEvent(event: Protocol.StreamEvent): Event | undefined {
  switch (event.event) {
    case "runtime":
      return Event.Runtime({ runtime: event.data.runtime });
    case "runtime.removed":
      return Event.RuntimeRemoved({ id: event.data.id });
    case "run":
      return Event.Run({ run: event.data.run });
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

export type Kernel = Effect.Success<ReturnType<typeof open>>;

export const open = Effect.fn("Kernel.open")(function* (options: {
  notebookPath: string;
  pythonExecutable: string;
  notebookId: typeof S.NotebookId.Type;
}) {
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
  const owned = <A extends { readonly notebook_id: typeof S.NotebookId.Type }>(
    record: A,
  ) => ({ ...record, notebook_id: options.notebookId });
  let runtime = Option.none<typeof S.Runtime.Type>();
  let doc = Document.empty;
  let cursor: string | undefined;
  let observed: Document.Revision | undefined;
  const declared = new Map<CellId, DeclaredCell>();

  const edits = yield* Queue.unbounded<CodeModeChange>();
  const frames = yield* SubscriptionRef.make({ doc, runtime });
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
        if (event.event === "run")
          event = {
            ...event,
            data: { ...event.data, run: owned(event.data.run) },
          };
        if (event.event === "runtime")
          event = {
            ...event,
            data: { ...event.data, runtime: owned(event.data.runtime) },
          };
        const before = doc;
        const previousRuntime = runtime;
        doc = Document.update(doc, event);
        const record = kernelEvent(event);
        if (record) {
          if (record._tag === "Reset") {
            runtime = Option.none();
            replay = [];
          }
          if (record._tag === "Runtime") runtime = Option.some(record.runtime);
          if (
            record._tag === "RuntimeRemoved" &&
            Option.exists(runtime, (r) => r.id === record.id)
          )
            runtime = Option.none();
          if (doc.live) yield* Queue.offer(events, [record]);
          else replay.push(record);
        }
        if (event.event === "ready" && replay.length) {
          yield* Queue.offer(events, replay);
          replay = [];
        }
        if (
          doc.live &&
          Option.isSome(doc.revision) &&
          observed !== doc.revision.value
        ) {
          const revision = doc.revision.value;
          if (observed) {
            const created = new Map<CellId, LocalCell>();
            for (const id of revision.document.order) {
              if (HashMap.has(observed.cells, id) || declared.has(id)) continue;
              const cell = HashMap.getUnsafe(revision.cells, id);
              if (cell.code !== null)
                created.set(id, {
                  id,
                  name: cell.name,
                  config: cell.config,
                  code: cell.code,
                });
            }
            if (created.size)
              yield* Queue.offer(edits, {
                order: revision.document.order,
                created,
              });
          }
          observed = revision;
        }
        if (doc !== before || runtime !== previousRuntime)
          yield* SubscriptionRef.set(frames, { doc, runtime });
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
      doc = cursor === undefined ? Document.empty : { ...doc, live: false };
      if (cursor === undefined) {
        runtime = Option.none();
        replay = [Event.Reset()];
      }
      yield* SubscriptionRef.set(frames, { doc, runtime });
      if (!closed.aborted) yield* Effect.sleep("250 millis");
    }
    yield* Queue.offer(events, [Event.Exited()]);
    yield* SubscriptionRef.set(frames, {
      doc: { ...doc, live: false },
      runtime,
    });
  }).pipe(Effect.forkScoped);

  function waitFor<A>(
    select: (
      model: Document.Model & { runtime: Option.Option<typeof S.Runtime.Type> },
    ) => A | undefined,
  ) {
    return Effect.suspend(() => {
      if (closed.aborted)
        return Effect.fail(
          new Error({ message: "The notebook host stopped." }),
        );
      return SubscriptionRef.changes(frames).pipe(
        Stream.takeWhile(() => !closed.aborted),
        Stream.filterMap(({ doc, runtime }) => {
          const result = doc.live ? select({ ...doc, runtime }) : undefined;
          return result === undefined
            ? Result.failVoid
            : Result.succeed(result);
        }),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
        Effect.timeout("60 seconds"),
        Effect.mapError(
          () =>
            new Error({
              message: "The host did not report the requested notebook state.",
            }),
        ),
      );
    });
  }
  const revision = (version = 0) =>
    waitFor((model) =>
      Option.getOrUndefined(
        Option.filter(
          model.revision,
          ({ document }) => document.version >= version,
        ),
      ),
    );
  const initial = yield* revision();
  // The editor owns the blank placeholder supplied by marimo at startup.
  for (const id of initial.document.order)
    declared.set(id, {
      cell: { id, code: "" },
      etag: HashMap.getUnsafe(initial.cells, id).etag,
    });
  const edit = (changes: readonly (typeof S.Change.Type)[]) =>
    client.Notebook.edit({ ...mutation(), payload: { changes } });
  const waitForRuntime = Effect.fnUntraced(function* (
    runtime: typeof S.Runtime.Type,
    until: "ready" | "ended",
  ) {
    if (runtime.state.status === until) return undefined;
    const state = yield* waitFor((model) =>
      Option.getOrUndefined(
        Option.flatMap(model.runtime, (seen) =>
          seen.id === runtime.id &&
          (seen.state.status === until || seen.state.status === "ended")
            ? Option.some(seen.state)
            : Option.none(),
        ),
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
  const submitRun = Effect.fnUntraced(function* (
    cells: readonly (typeof S.RequestedCell.Type)[],
  ) {
    const runtime = yield* client.Notebook.start({
      ...mutation(),
      payload: {},
    });
    yield* waitForRuntime(runtime.body, "ready");
    return owned(
      yield* client.Notebook.run({ ...mutation(), payload: { cells } }),
    );
  });
  const control = Effect.fn("Kernel.control")(function* (
    operation: "interrupt" | "restart" | "stop",
  ) {
    const runtime = yield* client.Notebook[operation](mutation());
    if (operation !== "interrupt")
      yield* waitForRuntime(runtime, operation === "stop" ? "ended" : "ready");
  }, Effect.mapError(asError));
  const cancel = (runId: typeof S.RunId.Type) =>
    client.Notebook.cancel({
      ...mutation(),
      params: { ...params, runId },
    }).pipe(Effect.map(owned), Effect.mapError(asError));
  const run = Effect.fn("Kernel.run")(function* (
    cells: readonly LocalCell[],
    targets: readonly CellId[],
  ) {
    // Reserve creates before writing. A late event or a lost receipt still belongs
    // to this declaration, and a later run can remove a cell the editor deleted.
    for (const cell of cells)
      if (!declared.has(cell.id)) declared.set(cell.id, { cell, etag: "" });
    const submit = Effect.fnUntraced(function* (version: number) {
      let confirmed = yield* revision(version);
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
        const receipt = yield* edit(changes);
        confirmed = yield* revision(receipt.document.version);
      }
      declared.clear();
      for (const cell of cells)
        declared.set(cell.id, {
          cell,
          etag: HashMap.getUnsafe(confirmed.cells, cell.id).etag,
        });
      const requested = [];
      for (const id of targets) {
        const cell = HashMap.get(confirmed.cells, id);
        if (Option.isNone(cell))
          return yield* Effect.fail(
            new Error({
              message: "A requested cell disappeared while preparing the run.",
            }),
          );
        requested.push({ id, etag: cell.value.etag });
      }
      return yield* submitRun(requested);
    });
    return yield* submit(0).pipe(
      Effect.catchTag("PreconditionFailedProblem", (error) =>
        submit(error.document.version),
      ),
      Effect.mapError(asError),
    );
  });
  return {
    run,
    cancel,
    control,
    events: Stream.fromQueue(events),
    codeModeChanges: Stream.fromQueue(edits),
  };
}, Effect.mapError(asError));
