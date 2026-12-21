/**
 * Connects the host to the application's notebook compute backend.
 * @module
 *
 * The host assigns runtime and run IDs. Commands return when accepted.
 * The backend reports progress and results separately, in order per runtime.
 */
import * as Notebook from "@marimo-team/host-protocol/Notebook";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Layer, Schema } from "effect";
import { Rpc, type RpcClient, RpcGroup, RpcTest } from "effect/rpc";

const eventNames = Schema.Literals([
  "run",
  "execution",
  "output",
  "console",
  "input",
  "variable",
  "run.removed",
  "execution.removed",
  "console.removed",
  "variable.removed",
] satisfies ReadonlyArray<Notebook.StreamEvent["event"]>);
const isExecutionEvent = Schema.is(eventNames);
type Member = (typeof Notebook.StreamEvent.members)[number];

/**
 * Selects the notebook records and removals that a runtime can produce.
 *
 * The host assigns the stream cursor, timestamp and originating request ID.
 */
const ExecutionEvent = Schema.Union(
  Notebook.StreamEvent.members.filter(
    (member): member is Extract<Member, { Type: { event: typeof eventNames.Type } }> =>
      isExecutionEvent(member.fields.event.ast.literal),
  ),
);

/** Describes a change to a runtime or its work. */
export const Report = Schema.TaggedUnion({
  /** The runtime is starting and may have a progress message. */
  Starting: { message: Schema.NullOr(Schema.String) },
  /** The runtime accepts work and reports its marimo version if known. */
  Ready: { marimoVersion: Schema.NullOr(Schema.String) },
  /** The runtime added, updated or removed a run, execution or item. */
  Record: { event: ExecutionEvent },
  /** The next snapshot replaces this runtime's runs, executions and items. */
  Reset: {},
  /** The runtime stopped at the host's request. */
  Stopped: {},
  /** The runtime failed to start or exited unexpectedly. */
  Exited: { message: Schema.NullOr(Schema.String) },
});

export type Report = typeof Report.Type;

/** Indicates that the backend could not accept a command. */
export class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()("Runtimes.Unavailable", {
  message: Schema.String,
}) {}

const runtime = Schemas.RuntimeId;

/** Defines the commands and report stream for one host's runtimes. */
export const Rpcs = RpcGroup.make(
  /** Starts a runtime under the ID assigned by the host. */
  Rpc.make("Start", {
    payload: { runtime, notebook: Schemas.Notebook },
    primaryKey: (payload) => payload.runtime,
    error: Unavailable,
  }),

  /** Discards the runtime's memory. Safe to repeat. */
  Rpc.make("Stop", { payload: { runtime }, error: Unavailable }),

  /** Runs the requested cells using the document snapshot taken at acceptance. */
  Rpc.make("Run", {
    payload: {
      runtime,
      run: Schemas.Run,
      /** All cells in document order, including those outside the run. */
      cells: Schema.Array(Schemas.Cell),
    },
    primaryKey: (payload) => payload.run.id,
    error: Unavailable,
  }),

  /** Evaluates the scratch code in the queued run's origin. */
  Rpc.make("Execute", {
    payload: { runtime, run: Schemas.Run },
    primaryKey: (payload) => payload.run.id,
    error: Unavailable,
  }),

  /** Cancels one run without affecting the next one. */
  Rpc.make("Cancel", { payload: { runtime, run: Schemas.RunId }, error: Unavailable }),

  /** Interrupts active work and cancels all queued runs. */
  Rpc.make("Interrupt", { payload: { runtime }, error: Unavailable }),

  /** Delivers the answer only to the named input. */
  Rpc.make("Reply", {
    payload: { runtime, input: Schemas.ItemId, value: Schema.String },
    error: Unavailable,
  }),

  /**
   * Streams reports from start through the final Stopped or Exited report.
   *
   * The host subscribes after Start succeeds. Retain early reports until it
   * subscribes. Cancelling the subscription does not request a stop.
   */
  Rpc.make("Reports", { payload: { runtime }, success: Report, stream: true }),
);

/** Provides the runtime client shared by the host's notebooks. */
export class Service extends Context.Service<
  Service,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>>
>()("@marimo/host/Runtimes") {}

/** Connects the host to handlers supplied with `Rpcs.toLayer` in the same process. */
export const layerInProcess = Layer.effect(
  Service,
  RpcTest.makeClient(Rpcs, { spanPrefix: "Runtimes", disableFatalDefects: true }),
);
