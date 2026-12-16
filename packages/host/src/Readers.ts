/**
 * Delivers committed changes to the readers of a stream.
 * @module
 *
 * A reader subscribes before it reads the snapshot or replay. A write
 * that commits during the read can appear in both the result and the
 * queue. The reader skips queued events up to the end of the read.
 */
import { Cause, Effect, Queue, Stream } from "effect";

import * as Records from "./Records.ts";

/** Shares live events among readers of the same stream. */
export interface Interface<Event> {
  /**
   * Queues a committed event for each matching reader without blocking the writer.
   *
   * Each reader can buffer 1,024 events. If another event arrives while
   * the buffer is full, the stream ends after the buffered events drain.
   * The reader can reconnect with its last processed cursor.
   */
  readonly publish: (written: Records.Written<Event>) => Effect.Effect<void>;

  /** Closes all readers of the stream once they drain their queues. */
  readonly end: (stream: string) => Effect.Effect<void>;

  /**
   * Streams the initial read and then each matching write in commit order.
   *
   * Use the same stream and filters for `open` and the live subscription.
   * Ending the stream releases the subscription.
   */
  readonly follow: <E, R>(
    stream: string,
    filters: Records.Filters,
    open: Effect.Effect<Records.Opened<Event>, E, R>,
  ) => Stream.Stream<Event, E, R>;
}

const bufferSize = 1024;

/** Creates an in-memory set of readers shared by the handlers for one database. */
export const make = <Event>(): Interface<Event> => {
  type Connection = {
    queue: Queue.Queue<Records.Written<Event>, Cause.Done>;
    filters: Records.Filters;
  };

  const connections = new Map<string, Set<Connection>>();

  const follow: Interface<Event>["follow"] = (stream, filters, open) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<Records.Written<Event>, Cause.Done>(bufferSize);
        const reader = { queue, filters };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const readers = connections.get(stream) ?? new Set<Connection>();
            connections.set(stream, readers.add(reader));
            return readers;
          }),
          (readers) =>
            Effect.sync(() => {
              readers.delete(reader);
              if (readers.size === 0) connections.delete(stream);
            }),
        );
        const opened = yield* open;
        return Stream.concat(
          Stream.fromIterable(opened.events),
          Stream.fromQueue(queue).pipe(
            Stream.filter((written) => written.sequence > opened.sequence),
            Stream.map((written) => written.event),
          ),
        );
      }),
    );

  return {
    publish: (written) =>
      Effect.sync(() => {
        for (const { queue, filters } of connections.get(written.stream) ?? []) {
          if (Records.matches(filters, written) && !Queue.offerUnsafe(queue, written)) {
            Queue.endUnsafe(queue);
          }
        }
      }),
    end: (stream) =>
      Effect.sync(() => {
        for (const { queue } of connections.get(stream) ?? []) {
          Queue.endUnsafe(queue);
        }
      }),
    follow,
  };
};
