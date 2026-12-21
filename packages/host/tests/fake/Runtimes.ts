/**
 * Lets a test observe runtime commands and send reports before or after acceptance.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { type Cause, Effect, Layer, MutableHashMap, Option, Queue, Stream } from "effect";

import * as Runtimes from "../../src/Runtimes/Rpcs.ts";

type RuntimeId = typeof Schemas.RuntimeId.Type;
type ReportQueue = Queue.Queue<Runtimes.Report, Cause.Done>;
export type StartCommand = {
  readonly runtime: RuntimeId;
  readonly notebook: typeof Schemas.Notebook.Type;
  readonly reports: ReportQueue;
};

const unexpectedCommand = () => Effect.die(new Error("Unexpected execution command"));

export interface Options {
  readonly acceptStart?: Effect.Effect<void, Runtimes.Unavailable>;
}

/**
 * Builds an in-process backend and effects for observing the commands it receives.
 *
 * Each `nextStart` yields the command and a queue for that runtime's reports.
 */
export const make = (options: Options = {}) =>
  Effect.gen(function* () {
    const starts = yield* Queue.unbounded<StartCommand>();
    const stops = yield* Queue.unbounded<RuntimeId>();
    const reportQueues = MutableHashMap.empty<RuntimeId, ReportQueue>();

    const handlers = Runtimes.Rpcs.toLayer({
      Start: Effect.fnUntraced(function* (command) {
        const reports = yield* Queue.unbounded<Runtimes.Report, Cause.Done>();
        MutableHashMap.set(reportQueues, command.runtime, reports);

        yield* Queue.offer(starts, { ...command, reports });
        yield* options.acceptStart ?? Effect.void;
      }),
      Stop: (command) => Effect.asVoid(Queue.offer(stops, command.runtime)),
      Reports: (request) => {
        const maybeReports = MutableHashMap.get(reportQueues, request.runtime);
        if (Option.isNone(maybeReports)) {
          return Stream.make(Runtimes.Report.cases.Exited.make({ message: "Unknown runtime" }));
        }

        return Stream.fromQueue(maybeReports.value);
      },
      Run: unexpectedCommand,
      Execute: unexpectedCommand,
      Cancel: unexpectedCommand,
      Interrupt: unexpectedCommand,
      Reply: unexpectedCommand,
    });

    return {
      layer: Layer.provide(Runtimes.layerInProcess, handlers),
      nextStart: Queue.take(starts),
      nextStop: Queue.take(stops),
      pendingStartCount: Queue.size(starts),
      pendingStopCount: Queue.size(stops),
    };
  });
