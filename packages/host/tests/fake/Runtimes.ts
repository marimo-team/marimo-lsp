/**
 * Records commands in submission order and keeps reports across host subscriptions.
 * @module
 */
import type { Schemas } from "@marimo-team/host-protocol";
import { type Cause, Effect, Layer, Queue, Stream } from "effect";

import * as Runtimes from "../../src/Runtimes/Protocol.ts";

type RuntimeId = typeof Schemas.RuntimeId.Type;
type ReportQueue = Queue.Queue<Runtimes.Report, Cause.Done>;

export type StartCommand = typeof Runtimes.Command.cases.Start.Type & {
  readonly reports: ReportQueue;
};

/** Keeps the backend alive independently of the host under test. */
export const make = Effect.fnUntraced(function* () {
  const starts = yield* Queue.unbounded<StartCommand>();
  const stops = yield* Queue.unbounded<RuntimeId>();
  const commands = yield* Queue.unbounded<Runtimes.Command>();
  const reports = new Map<RuntimeId, ReportQueue>();

  const layer = Layer.succeed(Runtimes.Service, {
    submit: Effect.fnUntraced(function* (command) {
      switch (command._tag) {
        case "Start": {
          const queue = yield* Queue.unbounded<Runtimes.Report, Cause.Done>();
          reports.set(command.runtime, queue);
          yield* Queue.offer(starts, { ...command, reports: queue });
          break;
        }
        case "Stop":
          yield* Queue.offer(stops, command.runtime);
          break;
        default:
          yield* Queue.offer(commands, command);
      }
    }),
    reports: (runtime) => {
      const queue = reports.get(runtime);
      if (!queue) {
        return Stream.make(Runtimes.Report.cases.Exited.make({ message: "Unknown runtime" }));
      }
      return Stream.fromQueue(queue);
    },
  });

  return {
    layer,
    nextStart: Queue.take(starts),
    nextStop: Queue.take(stops),
    pendingStartCount: Queue.size(starts),
    pendingStopCount: Queue.size(stops),
    commands,
  };
});
