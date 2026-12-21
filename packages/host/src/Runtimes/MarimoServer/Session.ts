/**
 * Runs one server session and buffers reports while the host is detached.
 * @module
 */
import { Schemas } from "@marimo-team/host-protocol";
import { Cause, DateTime, Effect, Latch, Queue, type Scope, Stream } from "effect";

import type * as Runtimes from "../Protocol.ts";
import * as Client from "./Client.ts";
import * as Records from "./Records.ts";

type Start = typeof Runtimes.Command.cases.Start.Type;
type Command = Exclude<Runtimes.Command, { _tag: "Start" | "Stop" }>;
type RunId = typeof Schemas.RunId.Type;

/**
 * Accepts commands immediately and provisions the server in the background.
 *
 * Stop can interrupt startup. Other commands wait in submission order while
 * the session reads events independently, including requests for input.
 */
export const make = Effect.fn("MarimoServer.start")(function* <R>(
  start: Start,
  provision: (
    request: Pick<Start, "notebook" | "runtime">,
  ) => Effect.Effect<Client.Server, Client.Unavailable, R | Scope.Scope>,
) {
  const stop = yield* Latch.make();
  const commands = yield* Queue.unbounded<Command>();
  const reports = yield* Queue.unbounded<Runtimes.Report, Cause.Done>();

  // A cancellation during document sync can still prevent submission.
  const queuedRuns = new Set<RunId>();

  const submit = Effect.fnUntraced(function* (command: Exclude<Runtimes.Command, Start>) {
    switch (command._tag) {
      case "Stop":
        yield* stop.open;
        return;
      case "Cancel":
        queuedRuns.delete(command.run);
        break;
      case "Interrupt":
        queuedRuns.clear();
        break;
      case "Run":
      case "Execute":
        queuedRuns.add(command.run.id);
        break;
    }
    yield* Queue.offer(commands, command);
  });

  const serve = Effect.gen(function* () {
    const details = yield* provision({ notebook: start.notebook, runtime: start.runtime });
    const server = yield* Client.connect(details);
    const records = Records.make({
      notebook: start.notebook.id,
      runtime: start.runtime,
      serverRuntime: server.runtime,
    });

    const receiveReports = server.events.pipe(
      Stream.runForEachArray((batch) => {
        // Preserve earlier reports if a later event in this batch ends the runtime.
        const batchReports: Runtimes.Report[] = [];
        return Effect.gen(function* () {
          for (const event of batch) {
            const report = yield* records.translate(event);
            if (report) batchReports.push(report);
          }
        }).pipe(Effect.ensuring(Queue.offerAll(reports, batchReports)));
      }),
      Effect.andThen(
        Effect.fail(new Client.Unavailable({ message: "The marimo server disconnected." })),
      ),
    );

    const submitRun = Effect.fn("MarimoServer.submitRun")(function* (
      command: Extract<Command, { _tag: "Run" | "Execute" }>,
    ) {
      const run = command.run;
      const origin = run.origin;

      let syncResult;
      if (command._tag === "Run" && origin.kind === "cells" && queuedRuns.has(run.id)) {
        syncResult = yield* Effect.result(server.syncDocument(command.cells, origin.cell_ids));
      }

      // Check cancellation before reading the edit result. A cancelled run
      // stays cancelled even if the server rejected the edit.
      if (!queuedRuns.delete(run.id)) {
        const completedAt = Schemas.Timestamp.make(DateTime.formatIso(yield* DateTime.now));
        const state = {
          status: "completed",
          outcome: { kind: "cancelled" },
          started_at: null,
          completed_at: completedAt,
        } as const;
        yield* Queue.offer(reports, {
          _tag: "Record",
          event: { event: "run", data: { run: { ...run, state } } },
        });
        return undefined;
      }

      if (origin.kind === "code") {
        return yield* records.trackRun(command, server.execute(run.id, origin.code));
      }
      if (syncResult) {
        const cells = yield* Effect.fromResult(syncResult);
        return yield* records.trackRun(command, server.run(run.id, cells));
      }
      return yield* Effect.die("Unexpected run origin");
    });

    const dispatch = Effect.fnUntraced(function* (command: Command) {
      if (command._tag !== "Run" && command._tag !== "Execute") {
        yield* records.sendControl(server, command);
        return;
      }

      yield* submitRun(command).pipe(
        Effect.catch((error) => {
          const message = Client.rejectionMessage(error);
          if (message === undefined) return Effect.fail(error);
          return Queue.offer(reports, { _tag: "Rejected", run: command.run.id, message });
        }),
      );
    });

    const sendCommands = Stream.runForEach(Stream.fromQueue(commands), dispatch);
    return yield* Effect.raceFirst(receiveReports, sendCommands);
  });

  yield* serve.pipe(
    Effect.raceFirst(stop.await),
    // Release the server before a terminal report can trigger a restart.
    Effect.scoped,
    Effect.matchCauseEffect({
      onSuccess: () => Queue.offer(reports, { _tag: "Stopped" }),
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        let message = "Could not communicate with the marimo server.";
        if (error instanceof Client.Unavailable) message = error.message;
        return Queue.offer(reports, { _tag: "Exited", message });
      },
    }),
    Effect.andThen(Queue.end(reports)),
    Effect.forkScoped,
  );

  return { submit, reports: Stream.fromQueue(reports) };
});

export type Session = Effect.Success<ReturnType<typeof make>>;
