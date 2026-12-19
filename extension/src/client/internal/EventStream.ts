/**
 * Follows a catalog or notebook across snapshots, live updates and reconnects.
 * @module
 */
import type * as Host from "@marimo-team/host-protocol/Host";
import type * as Notebook from "@marimo-team/host-protocol/Notebook";
import { Data, Effect, Result, Schedule, type Scope, Stream } from "effect";
import { HttpClient, HttpClientError } from "effect/http";

import { ConnectionError, type UnknownEvent } from "./Http.ts";

type State<Model> = Data.TaggedEnum<{
  Snapshot: { model: Model };
  Replaying: { model: Model; cursor: string };
  Live: { model: Model; cursor: string };
}>;

interface Options<Model, Event, OpenError, StreamError> {
  readonly name: string;
  readonly initial: Model;

  readonly open: (headers: {
    cursor?: string;
  }) => Effect.Effect<
    Stream.Stream<Event | typeof UnknownEvent.Type, StreamError>,
    OpenError,
    Scope.Scope
  >;

  readonly update: (model: Model, event: Event) => Model;

  /** Which live events finish an update. Snapshots and replays always finish at ready. */
  readonly publish?: (event: Event) => boolean;
}

/** Waits for the first snapshot and shares the latest model with each subscriber. */
export const follow = Effect.fnUntraced(function* <
  Model,
  Event extends Host.StreamEvent | Notebook.StreamEvent,
  OpenError,
  StreamError,
>(options: Options<Model, Event, OpenError, StreamError>) {
  const State = Data.taggedEnum<State<Model>>();
  const initial = State.Snapshot({ model: options.initial });
  let state: State<Model> = initial;

  function applyEvent(event: Event | typeof UnknownEvent.Type) {
    // A reconnect must resume past unknown events and partially replayed edits.
    if (state._tag !== "Snapshot" && event.id !== undefined) {
      state = { ...state, cursor: event.id };
    }
    if ("_tag" in event) return Result.failVoid;

    switch (event.event) {
      case "reset": {
        const clear = state._tag !== "Snapshot";
        state = initial;
        return clear ? Result.succeed(state.model) : Result.failVoid;
      }

      case "ready": {
        state = State.Live({ model: state.model, cursor: event.id });
        return Result.succeed(state.model);
      }

      default: {
        state = { ...state, model: options.update(state.model, event) };
        if (state._tag !== "Live") return Result.failVoid;
        if (options.publish && !options.publish(event)) return Result.failVoid;
        return Result.succeed(state.model);
      }
    }
  }

  const open = Effect.gen(function* () {
    // Only a complete snapshot has a cursor we can resume from.
    if (state._tag === "Snapshot") {
      state = initial;
    } else {
      state = State.Replaying({ model: state.model, cursor: state.cursor });
    }

    const headers = state._tag === "Snapshot" ? {} : { cursor: state.cursor };
    const events = yield* options.open(headers);

    // A dropped response body ends this attempt. The next one resumes from state.
    return events.pipe(
      Stream.catchIf(HttpClientError.isHttpClientError, () => Stream.empty),
      Stream.filterMap(applyEvent),
    );
  });

  function canRetry(error: OpenError | StreamError) {
    if (state._tag === "Snapshot") return false;
    return (
      HttpClientError.isHttpClientError(error) &&
      HttpClient.isTransientError(error)
    );
  }

  const snapshots = Stream.unwrap(open).pipe(
    Stream.catchIf(canRetry, () => Stream.empty),
    Stream.repeat(Schedule.spaced("1 second")),
    Stream.mapError((cause) => {
      if (cause instanceof ConnectionError) return cause;
      return new ConnectionError({
        message: `Could not follow ${options.name}.`,
        cause,
      });
    }),
  );

  const changes = yield* snapshots.pipe(
    Stream.changes,
    // Broadcast replays whole chunks. Keep only the latest snapshot.
    Stream.rechunk(1),
    Stream.broadcast({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  // Heartbeats alone must not keep the caller waiting forever.
  yield* Stream.runHead(changes).pipe(
    Effect.timeout("60 seconds"),
    Effect.catchTag(
      "TimeoutError",
      () =>
        new ConnectionError({
          message: `Timed out waiting for ${options.name}.`,
        }),
    ),
  );

  return changes;
});
