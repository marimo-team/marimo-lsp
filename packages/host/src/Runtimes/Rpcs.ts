/**
 * Defines how the host sends work to a runtime and receives its reports.
 * @module
 *
 * The host assigns runtime and run IDs. The backend decides where each
 * runtime runs and how to reach it by ID. Commands return on acceptance.
 * For each runtime, execute cell runs and scratch code one at a time in
 * acceptance order. Report progress and results in order on `Reports`.
 */
import * as Protocol from "@marimo-team/host-protocol";
import { Schemas } from "@marimo-team/host-protocol";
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
] satisfies ReadonlyArray<Protocol.Notebook.StreamEvent["event"]>);
const isExecutionEvent = Schema.is(eventNames);
type Member = (typeof Protocol.Notebook.StreamEvent.members)[number];

const ExecutionEvent = Schema.Union(
  Protocol.Notebook.StreamEvent.members.filter(
    (member): member is Extract<Member, { Type: { event: typeof eventNames.Type } }> =>
      isExecutionEvent(member.fields.event.ast.literal),
  ),
);

/**
 * A notebook event that adds, updates or removes a run, execution or item.
 *
 * The host assigns its own cursor, timestamp and request ID when applicable.
 * It ignores these fields on incoming events.
 */
export type ExecutionEvent = typeof ExecutionEvent.Type;

/** Describes a change to a runtime or its work. */
export const Report = Schema.TaggedUnion({
  /** The runtime is starting and may have a progress message. */
  Starting: { message: Schema.NullOr(Schema.String) },
  /** The runtime accepts work and reports its marimo version if known. */
  Ready: { marimoVersion: Schema.NullOr(Schema.String) },
  /**
   * The runtime added, updated or removed a record.
   *
   * Send each execution before its items. The host uses the execution to
   * find the run each item belongs to. Only a runtime-initiated run may
   * first appear in a report. For a host request, report progress using
   * the run ID supplied with the command. Only remove completed work.
   */
  Record: { event: ExecutionEvent },
  /** The runtime discarded its memory at the host's request. */
  Stopped: {},
  /** The runtime failed to start or exited unexpectedly. */
  Exited: { message: Schema.NullOr(Schema.String) },
});

export type Report = typeof Report.Type;

/**
 * Indicates that the backend could not accept a command.
 *
 * Use a message suitable for the person running the notebook. Once a
 * command has been accepted, report its outcome through `Reports`.
 */
export class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()("Runtimes.Unavailable", {
  message: Schema.String,
}) {}

const runtime = Schemas.RuntimeId;

/** Defines the commands and report stream for one host's runtimes. */
export const Rpcs = RpcGroup.make(
  /** Accepts a new runtime ID and reports `Ready` when the kernel can take work. */
  Rpc.make("Start", {
    payload: { runtime, notebook: Schemas.Notebook },
    primaryKey: (payload) => payload.runtime,
    error: Unavailable,
  }),

  /**
   * Requests shutdown, including for a runtime that is still starting.
   *
   * Accept repeated requests and requests for unknown IDs. Report `Stopped`
   * once the runtime has discarded its memory.
   */
  Rpc.make("Stop", { payload: { runtime } }),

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
   * Streams one runtime's reports through its final `Stopped` or `Exited` report.
   *
   * The host subscribes after `Start` succeeds. Retain early reports until
   * it subscribes. Cancelling a subscription leaves the runtime running.
   *
   * When the host reattaches by ID, report missed changes, including
   * removals. If the runtime has ended, send its final report. For an
   * unknown ID, send `Exited`.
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
