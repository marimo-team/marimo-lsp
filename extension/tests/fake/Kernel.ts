/**
 * Supplies kernel event streams without launching a Python host.
 * @module
 */
import * as S from "@marimo-team/host-protocol/Schemas";
import { Deferred, Effect, Layer, Queue, Stream } from "effect";
import { SecureRandom } from "effect/crypto";

import * as Kernel from "../../src/host/notebook/Kernel.ts";

export function connection(
  events: Stream.Stream<readonly Kernel.Event[]>,
  overrides: Partial<Kernel.Connection> = {},
): Kernel.Connection {
  return {
    widgetClient: {
      setUIElementValues: () => Effect.void,
      sendModelValue: () => Effect.void,
      invokeFunction: () => Effect.void,
    },
    start: Effect.succeed({
      submit: () => Effect.die("Unexpected submission"),
      ended: Effect.never,
    }),
    cancel: () => Effect.die("Unexpected cancellation"),
    interrupt: Effect.die("Unexpected interrupt"),
    restart: Effect.die("Unexpected restart"),
    stop: Effect.die("Unexpected stop"),
    events,
    codeModeChanges: Stream.empty,
    ...overrides,
  };
}

const timestamp = S.Timestamp.make("2026-01-01T00:00:00Z");

/** Echoes the requested cell's source so tests can observe which editor submitted it. */
export const layer = Layer.succeed(Kernel.Service, {
  open: Effect.fnUntraced(function* ({ notebookId }: Kernel.Options) {
    const events = yield* Queue.unbounded<readonly Kernel.Event[]>();
    const ended = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(ended, undefined));
    const runtime = S.Runtime.make({
      id: S.RuntimeId.make(SecureRandom.uuidV4Unsafe()),
      notebook_id: notebookId,
      marimo_version: null,
      created_at: timestamp,
      state: { status: "ready" },
    });

    const submit: Kernel.Runtime["submit"] = Effect.fnUntraced(
      function* (cells, request) {
        if (!("targets" in request) || request.targets.length !== 1) {
          return yield* Effect.die("Expected a single cell");
        }
        const cell = cells.find(({ id }) => id === request.targets[0]);
        if (!cell) return yield* Effect.die("Missing target cell");

        const run = S.Run.make({
          id: S.RunId.make(SecureRandom.uuidV4Unsafe()),
          runtime_id: runtime.id,
          notebook_id: notebookId,
          origin: { kind: "cells", cell_ids: request.targets },
          created_at: timestamp,
          state: { status: "queued" },
        });
        const state = {
          status: "completed",
          started_at: timestamp,
          completed_at: timestamp,
          outcome: { kind: "succeeded" },
        } as const;
        const execution = S.Execution.make({
          id: S.ExecutionId.make(run.id),
          cell_id: cell.id,
          code_fingerprint: S.CodeFingerprint.make(cell.code),
          created_at: timestamp,
          run_id: run.id,
          runtime_id: runtime.id,
          caused_by_id: null,
          state: { ...state, depends_on: {} },
        });
        yield* Queue.offer(events, [
          Kernel.Event.Runtime({ runtime }),
          Kernel.Event.Execution({ execution }),
          Kernel.Event.Output({
            output: S.Output.make({
              id: S.ItemId.make(run.id),
              execution_id: execution.id,
              media: { mimetype: "text/plain", data: cell.code },
            }),
          }),
          Kernel.Event.Run({ run: { ...run, state } }),
        ]);
        return run;
      },
    );

    return connection(Stream.fromQueue(events), {
      start: Effect.succeed({ ended: Deferred.await(ended), submit }),
      restart: Effect.asVoid(Deferred.succeed(ended, undefined)),
    });
  }),
});
