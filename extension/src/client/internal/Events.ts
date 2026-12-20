/**
 * Resumes a host event stream from its last cursor.
 * @module
 */
import type * as Host from "@marimo-team/host-protocol/Host";
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import {
  Duration,
  Effect,
  Option,
  Result,
  Schedule,
  type Scope,
  Stream,
} from "effect";
import { Sse } from "effect/encoding";
import { HttpClient, HttpClientError } from "effect/http";

import { ConnectionError } from "./Http.ts";

/**
 * Emits a snapshot or replay together at `ready`, then one live event at a time.
 * A reset clears the cursor and immediately tells subscribers to discard their records.
 */
export function follow<
  Event extends Host.StreamEvent | Notebook.StreamEvent,
  OpenError,
  StreamError,
>(
  open: (headers: {
    cursor?: string;
  }) => Effect.Effect<
    Stream.Stream<Event | Sse.Event, StreamError>,
    OpenError,
    Scope.Scope
  >,
) {
  return Stream.suspend(() => {
    let cursor = Option.none<string>();
    let connected = false;
    let pending: Event[] = [];
    let delay = Duration.seconds(1);

    const connect = Effect.gen(function* () {
      // An interrupted snapshot starts over. A replay keeps its pending events.
      if (Option.isNone(cursor)) pending = [];

      const headers = Option.isSome(cursor) ? { cursor: cursor.value } : {};
      const events = yield* open(headers);

      let live = false;

      function receive(event: Event | Sse.Event) {
        // Unknown events still advance the cursor.
        if (Option.isSome(cursor) && event.id !== undefined) {
          cursor = Option.some(event.id);
        }

        if ("_tag" in event) return Result.failVoid;

        if (event.event === "reset") {
          cursor = Option.none();
          pending = [];
          live = false;

          return connected ? Result.succeed([event]) : Result.failVoid;
        }

        if (live) return Result.succeed([event]);

        pending.push(event);
        if (event.event !== "ready") return Result.failVoid;

        cursor = Option.some(event.id);
        connected = true;
        live = true;

        const batch = pending;
        pending = [];

        return Result.succeed(batch);
      }

      return events.pipe(
        Stream.catchIf(HttpClientError.isHttpClientError, () => Stream.empty),
        Stream.filterMap(receive),
      );
    });

    return Stream.unwrap(connect).pipe(
      Stream.catch((cause) => {
        if (Sse.Retry.is(cause)) {
          delay = cause.duration;
          return Stream.empty;
        }

        // A reset clears the cursor but keeps the subscription active.
        if (connected && HttpClient.isTransientError(cause)) {
          return Stream.empty;
        }

        if (cause instanceof ConnectionError) return Stream.fail(cause);

        return Stream.fail(
          new ConnectionError({
            message: "Could not follow host events.",
            cause,
          }),
        );
      }),
      Stream.repeat(
        Schedule.addDelay(Schedule.forever, () => Effect.succeed(delay)),
      ),
    );
  });
}

/** Waits for the first snapshot and replays the latest to each subscriber. */
export const share = Effect.fnUntraced(function* <A>(
  models: Stream.Stream<A, ConnectionError>,
  name: string,
) {
  const changes = yield* models.pipe(
    Stream.changes,
    // Broadcast replays whole chunks. Keep only the latest snapshot.
    Stream.rechunk(1),
    Stream.broadcast({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  // Heartbeats alone must not keep the caller waiting forever.
  yield* Effect.timeoutOrElse(Stream.runHead(changes), {
    duration: "60 seconds",
    orElse: () =>
      new ConnectionError({ message: `Timed out waiting for ${name}.` }),
  });

  return changes;
});
