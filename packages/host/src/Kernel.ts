/**
 * Defines the execution backend a local host uses to run Python.
 * @module
 *
 * Implement `Kernel.Service` to connect a backend. Notebook clients submit
 * work through `Session.Service`, which checks the requested revision and
 * owns the connection.
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Data, type Effect, Schema, type Scope, type Stream } from "effect";

import type { Client, WidgetEvent } from "./Widgets.ts";

type CellId = typeof Schemas.CellId.Type;
type Run = typeof Schemas.Run.Type;

/** Describes cells created by Python and where they belong in the notebook. */
export const CellInsertion = Schema.Struct({
  /** Full order in Python, including existing cells that anchor each insertion. */
  order: Schema.Array(Schemas.CellId),
  /** Only the new cells, keyed by the IDs Python assigned. */
  created: Schema.ReadonlyMap(Schemas.CellId, Schemas.CellInput),
});
export type CellInsertion = typeof CellInsertion.Type;

/** A notification from a kernel connection, delivered in backend order. */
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
  /** Discard live records before applying a fresh snapshot. */
  Reset: {};
  /** The connection ended. The session can retain completed results. */
  Exited: {};
}>;
export const Event = Data.taggedEnum<Event>();

/** Reports a failure to prepare, submit or follow work in a kernel. */
export class Error extends Data.TaggedError("Kernel.Error")<{
  readonly message: string;
}> {}

/** Preserves the detail from a host problem or the message from a backend error. */
export function asError(cause: unknown) {
  if (cause && typeof cause === "object" && "detail" in cause && typeof cause.detail === "string") {
    return new Error({ message: cause.detail });
  }

  const message = cause instanceof globalThis.Error ? cause.message : String(cause);
  return new Error({ message });
}

/** Runs scratch code without adding a cell, or runs the selected cell IDs. */
export type RunRequest = { readonly code: string } | { readonly targets: readonly CellId[] };

/** A cell to synchronize with Python, including the host's source fingerprint when available. */
export type CellInput = typeof Schemas.CellInput.Type & {
  readonly code_fingerprint?: typeof Schemas.CodeFingerprint.Type;
};

/** A Python runtime on one host connection. */
export interface Runtime {
  /** Completes on interruption, runtime replacement, or connection shutdown. */
  readonly ended: Effect.Effect<void>;
  /**
   * Synchronizes the complete revision with Python before submitting the request.
   *
   * Check `isCurrent` after synchronization. Return the receipt when Python
   * accepts the request. Execution results arrive through the connection's events.
   */
  readonly submit: (
    cells: readonly CellInput[],
    request: RunRequest,
    isCurrent?: () => boolean,
  ) => Effect.Effect<Run, Error>;
}

/** A scoped connection that can start successive Python runtimes for one notebook. */
export interface Connection {
  /** Sends widget requests from renderers to this notebook's kernel. */
  readonly widgetClient: Client<globalThis.Error>;
  /** Starts or reuses the notebook's Python runtime. */
  readonly start: Effect.Effect<Runtime, Error>;
  readonly cancel: (runId: typeof Schemas.RunId.Type) => Effect.Effect<Run, Error>;
  readonly interrupt: Effect.Effect<void, Error>;
  readonly restart: Effect.Effect<void, Error>;
  readonly stop: Effect.Effect<void, Error>;
  /** A snapshot or a replay after a reconnect arrives as one batch. */
  readonly events: Stream.Stream<readonly Event[]>;
  /** Cells the session must add to the host document, even when no editor is open. */
  readonly cellInsertions: Stream.Stream<CellInsertion>;
}

/** Launch settings for one notebook connection. */
export interface Options {
  readonly notebookPath: string;
  readonly python: { readonly executable: string; readonly args: readonly string[] };
  /** Use this ID on every run and runtime reported to the host. */
  readonly notebookId: typeof Schemas.NotebookId.Type;
}

/** Opens a Python kernel in the caller's connection scope. */
export interface Interface {
  /** Closing the scope releases the connection and stops its kernel. */
  readonly open: (options: Options) => Effect.Effect<Connection, Error, Scope.Scope>;
}

/** Supplies the backend used by `Session.layer`. */
export class Service extends Context.Service<Service, Interface>()("@marimo/Kernel") {}
