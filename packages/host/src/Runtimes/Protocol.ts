/**
 * Defines the commands and reports exchanged with a runtime backend.
 * @module
 */
import * as Protocol from "@marimo-team/host-protocol";
import { Schemas } from "@marimo-team/host-protocol";
import { Context, type Effect, Schema, type Stream } from "effect";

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

/** Checks whether a notebook event name belongs to an execution record or removal. */
export const isExecutionEventName = Schema.is(eventNames);

type Member = (typeof Protocol.Notebook.StreamEvent.members)[number];

const ExecutionEvent = Schema.Union(
  Protocol.Notebook.StreamEvent.members.filter(
    (member): member is Extract<Member, { Type: { event: typeof eventNames.Type } }> =>
      isExecutionEventName(member.fields.event.ast.literal),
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
  Record: {
    event: ExecutionEvent,
    /** For a cancelled input, echo the requestId of the Cancel or Interrupt that closed it. */
    cancelledBy: Schema.optionalKey(Schema.String),
  },
  /** The backend could not start a queued run. */
  Rejected: {
    run: Schemas.RunId,
    message: Schema.String,
  },
  /** The runtime discarded its memory at the host's request. */
  Stopped: {},
  /** The runtime failed to start or exited unexpectedly. */
  Exited: { message: Schema.NullOr(Schema.String) },
});

export type Report = typeof Report.Type;

const runtime = Schemas.RuntimeId;

/** A request to the backend for a runtime identified by the host. */
export const Command = Schema.TaggedUnion({
  /** Report Ready when the kernel can take work or Exited if startup fails. */
  Start: {
    runtime,
    notebook: Schemas.Notebook,
  },

  /** Accept repeated stops, including during startup. Report Stopped after shutdown. */
  Stop: { runtime },

  /** Run the requested cells using the whole document as it was at submission. */
  Run: {
    runtime,
    run: Schemas.Run,
    cells: Schema.Array(Schemas.Cell),
  },

  /** Evaluate the scratch code in the run's origin. */
  Execute: {
    runtime,
    run: Schemas.Run,
  },

  /** Remove a queued run or interrupt it if active. Leave its successor alone. */
  Cancel: {
    runtime,
    run: Schemas.RunId,
    requestId: Schema.String,
  },

  /** Cancel queued runs and interrupt current work, including work outside a run. */
  Interrupt: {
    runtime,
    requestId: Schema.String,
  },

  /**
   * Deliver the text unchanged to the named input. If delivery fails,
   * report its execution as failed or cancelled. The input stays answered.
   */
  Reply: {
    runtime,
    input: Schemas.ItemId,
    value: Schemas.InputReplyRequest.fields.value,
  },
});

export type Command = typeof Command.Type;

/** Provides compute for the host's notebooks. */
export class Service extends Context.Service<
  Service,
  {
    /**
     * Accept a command locally while the host holds its write lock.
     *
     * Return without waiting for I/O. The backend owns accepted commands
     * even when the host detaches. Preserve submission order per runtime,
     * execute one run at a time and report outcomes through `reports`.
     * An interrupt must leave later work alone.
     */
    readonly submit: (command: Command) => Effect.Effect<void>;

    /**
     * Stream reports in order through Stopped or Exited.
     *
     * Retain early reports until the host subscribes. Closing a subscription
     * leaves the runtime running. On reattachment, report missed changes,
     * including removals. For an unknown runtime, report Exited.
     */
    readonly reports: (runtime: typeof Schemas.RuntimeId.Type) => Stream.Stream<Report>;
  }
>()("@marimo/host/Runtimes") {}
