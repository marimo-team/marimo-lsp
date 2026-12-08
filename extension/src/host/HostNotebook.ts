/**
 * A scoped client for one notebook. One SSE reader translates host records into
 * messages for the model, regardless of how many consumers are watching. Commands
 * go over HTTP. Their effects on the notebook arrive on that same stream.
 */
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Data, Effect, Option, Result, Stream, SubscriptionRef } from "effect";

import * as Launcher from "./Launcher.ts";
import * as NotebookModel from "./NotebookModel.ts";

export class Error extends Data.TaggedError("HostNotebook.Error")<{
  readonly message: string;
}> {}

export interface Frame {
  readonly model: NotebookModel.Model;
  readonly cell?: NotebookModel.CellId;
  readonly snapshot: boolean;
}

export type Client = Effect.Success<ReturnType<typeof open>>;

export const open = Effect.fn("HostNotebook.open")(function* (options: {
  notebookPath: string;
  pythonExecutable: string;
  notebookId: typeof S.NotebookId.Type;
  onChange: (frame: Frame) => Effect.Effect<void>;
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
  const frames = yield* SubscriptionRef.make<Frame>({
    model: NotebookModel.empty,
    snapshot: true,
  });
  const changes = SubscriptionRef.changes(frames);
  let model = NotebookModel.empty;
  let cursor: string | undefined;
  const dispatch = Effect.fnUntraced(function* (
    message: NotebookModel.Message,
  ) {
    const previous = model;
    if (message._tag === "ReceivedRun")
      message = { ...message, run: owned(message.run) };
    if (message._tag === "ReceivedRuntime")
      message = { ...message, runtime: owned(message.runtime) };
    model = NotebookModel.update(previous, message);
    // Buffer the initial snapshot and reconnect replay until references resolve.
    if (
      !model.live &&
      message._tag !== "Disconnected" &&
      message._tag !== "ReceivedReset" &&
      message._tag !== "RemovedNotebook"
    )
      return;
    if (message._tag === "ReceivedCell" || message._tag === "RemovedCell")
      return;
    const frame = {
      model,
      snapshot: message._tag === "ReceivedReady",
      cell: NotebookModel.affectedCell(previous, message),
    };
    yield* SubscriptionRef.set(frames, frame);
    yield* options.onChange(frame);
  });
  const read = Effect.gen(function* () {
    const events = yield* client.Notebook.events({
      params,
      headers: cursor === undefined ? {} : { cursor },
      query: {
        kinds: "notebook,document,cell,runtime,run,execution,output,console",
      },
    });
    yield* Stream.runForEach(events, (event) =>
      Effect.gen(function* () {
        const message = NotebookModel.received(event);
        if (message) yield* dispatch(message);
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
      yield* dispatch({
        _tag: cursor === undefined ? "ReceivedReset" : "Disconnected",
      });
      if (!closed.aborted) yield* Effect.sleep("250 millis");
    }
    yield* dispatch({ _tag: "Disconnected" });
  }).pipe(Effect.forkScoped);

  function waitFor<A>(select: (model: NotebookModel.Model) => A | undefined) {
    return Effect.suspend(() => {
      if (closed.aborted)
        return Effect.fail(
          new Error({ message: "The notebook host stopped." }),
        );
      const current = SubscriptionRef.getUnsafe(frames).model;
      const value = current.live ? select(current) : undefined;
      if (value !== undefined) return Effect.succeed(value);
      return changes.pipe(
        Stream.takeWhile(() => !closed.aborted),
        Stream.filterMap(({ model }) => {
          const result = model.live ? select(model) : undefined;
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
      model.revision && model.revision.document.version >= version
        ? model.revision
        : undefined,
    );
  const initial = yield* revision();
  const edit = (changes: readonly (typeof S.Change.Type)[]) =>
    client.Notebook.edit({ ...mutation(), payload: { changes } });
  const waitForRuntime = Effect.fnUntraced(function* (
    runtime: typeof S.Runtime.Type,
    until: "ready" | "ended",
  ) {
    if (runtime.state.status === until) return undefined;
    const state = yield* waitFor((model) => {
      const seen = model.runtime;
      return seen?.id === runtime.id &&
        (seen.state.status === until || seen.state.status === "ended")
        ? seen.state
        : undefined;
    });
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
  const run = Effect.fn("HostNotebook.run")(function* (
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
  const control = Effect.fn("HostNotebook.control")(function* (
    operation: "interrupt" | "restart" | "stop",
  ) {
    const runtime = yield* client.Notebook[operation](mutation());
    if (operation !== "interrupt")
      yield* waitForRuntime(runtime, operation === "stop" ? "ended" : "ready");
  });
  const cancel = (runId: typeof S.RunId.Type) =>
    client.Notebook.cancel({
      ...mutation(),
      params: { ...params, runId },
    }).pipe(Effect.map(owned));
  const revisions = changes.pipe(
    Stream.filterMap(({ model }) =>
      model.live && model.revision
        ? Result.succeed(model.revision)
        : Result.failVoid,
    ),
    Stream.changesWith((a, b) => a === b),
  );
  return {
    closed,
    initial,
    revision,
    revisions,
    frame: SubscriptionRef.get(frames),
    edit,
    run,
    cancel,
    control,
  };
});
