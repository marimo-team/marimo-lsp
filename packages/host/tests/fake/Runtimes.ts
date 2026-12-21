/**
 * Lets a test observe runtime commands and send reports before or after acceptance.
 * @module
 */
import type { Schemas } from "@marimo-team/host-protocol";
import { type Cause, Effect, Layer, MutableHashMap, Option, Queue, Stream } from "effect";
import type { Rpc, RpcGroup } from "effect/rpc";

import * as Runtimes from "../../src/Runtimes/Rpcs.ts";

type Commands = Rpc.ByTag<RpcGroup.Rpcs<typeof Runtimes.Rpcs>>;
type RuntimeId = typeof Schemas.RuntimeId.Type;
type ReportQueue = Queue.Queue<Runtimes.Report, Cause.Done>;
export type StartCommand = Rpc.Payload<Commands["Start"]> & {
  readonly reports: ReportQueue;
};

const unexpectedCommand = () => Effect.die(new Error("Unexpected execution command"));

export interface Options {
  readonly acceptExecute?: Effect.Effect<void, Runtimes.Unavailable>;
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
    const runs = yield* Queue.unbounded<Rpc.Payload<Commands["Run"]>>();
    const executions = yield* Queue.unbounded<Rpc.Payload<Commands["Execute"]>>();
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
      Run: (command) => Effect.asVoid(Queue.offer(runs, command)),
      Execute: Effect.fnUntraced(function* (command) {
        yield* Queue.offer(executions, command);
        yield* options.acceptExecute ?? Effect.void;
      }),
      Cancel: unexpectedCommand,
      Interrupt: unexpectedCommand,
      Reply: unexpectedCommand,
    });

    return {
      layer: Layer.provide(Runtimes.layerInProcess, handlers),
      nextStart: Queue.take(starts),
      nextStop: Queue.take(stops),
      nextRun: Queue.take(runs),
      nextExecute: Queue.take(executions),
      pendingRunCount: Queue.size(runs),
      pendingExecuteCount: Queue.size(executions),
      pendingStartCount: Queue.size(starts),
      pendingStopCount: Queue.size(stops),
    };
  });
