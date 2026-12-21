/**
 * Stores the current state of one event stream in SQLite.
 * @module
 *
 * Each object has one record, identified by its kind and ID. Writing a
 * record replaces the previous version. A reader can take a snapshot or
 * use a cursor to read the changes since its last visit.
 *
 * The store retains a limited history of removals and custom events.
 * A reader whose cursor predates that history gets a `reset` event
 * followed by a fresh snapshot.
 */
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { SqlClient, type SqlError } from "effect/sql";

/** Describes how the store identifies and encodes a record. */
export interface Kind<A> {
  /** The event name for writes. Removals append `.removed` to this name. */
  readonly name: string;
  readonly encode: (record: A) => Effect.Effect<string>;
  readonly decode: (text: string) => Effect.Effect<A>;
  readonly id: (record: A) => string;
  /**
   * Identifies this record's owner.
   *
   * Store the owner first. Removing it removes all its descendants.
   * A record cannot change owners.
   */
  readonly owner?: (record: A) => Owner;
  /**
   * Identifies the run of a root record. Descendants inherit the run ID.
   * Writes to descendants and removals inherit the request ID for that run
   * unless the caller supplies one.
   */
  readonly run?: (record: A) => string | undefined;
}

/** Identifies a record within a stream. */
export interface Owner {
  readonly kind: string;
  readonly id: string;
}

/**
 * Defines a record kind and the schema for its stored JSON.
 *
 * Use the same kind for every read and write of a given object. The
 * stream's event schema must accept the events this kind produces.
 *
 * @example
 * ```ts
 * import { Schemas } from "@marimo-team/host-protocol";
 * import * as Records from "./Records.ts";
 *
 * const Notebooks = Records.kind("notebook", Schemas.Notebook, {
 *   id: (notebook) => notebook.id,
 *   owner: (notebook) => ({ kind: "project", id: notebook.project_id }),
 * });
 * ```
 */
export const kind = <S extends Schema.ConstraintCodec<unknown, unknown>>(
  name: string,
  schema: S,
  options: Pick<Kind<S["Type"]>, "id" | "owner" | "run">,
): Kind<S["Type"]> => {
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema));
  const encode = Schema.encodeEffect(codec);
  const decode = Schema.decodeUnknownEffect(codec);
  return {
    ...options,
    name,
    encode: (record) => Effect.orDie(encode(record)),
    decode: (text) => Effect.orDie(decode(text)),
  };
};

/** Selects records and events that match every supplied filter. */
export interface Filters {
  /** Includes records and removals of these kinds. Include `custom` for custom events. */
  readonly kinds?: ReadonlyArray<string> | undefined;
  /** Excludes custom events and records outside the specified run. */
  readonly run?: string | undefined;
}

/** A custom event appears in live updates and replay, never in a snapshot. */
interface Custom {
  readonly type: string;
  readonly data: typeof Schema.Json.Type;
}

/** Pairs a committed event with the information needed to route it to readers. */
export interface Written<E> {
  readonly event: E;
  readonly stream: string;
  /** Increases with each write in this stream. */
  readonly sequence: number;
  /** Uses the original record kind for removals and `custom` for custom events. */
  readonly kind: string;
  readonly run: string | undefined;
}

/** Contains a snapshot or replay and the position it covers. */
export interface Opened<E> {
  /**
   * The initial events end with `ready`, whose ID is the cursor for this read.
   *
   * A snapshot lists owners before descendants and preserves write order
   * at each depth. Snapshot records omit event IDs and timestamps. A run
   * and its results carry the request ID while the run is in progress.
   *
   * A replay includes the latest version of each changed record, removals
   * and custom events in write order. If the host cannot resume, the first
   * event is `reset` and a snapshot follows.
   */
  readonly events: ReadonlyArray<E>;
  /** Skip live events at or below this sequence to avoid duplicate delivery. */
  readonly sequence: number;
}

/**
 * Reads and writes the records of one stream.
 *
 * `E` is the stream's event type. Every event returned or published has been
 * decoded with the stream's event schema.
 */
export interface Interface<E> {
  readonly stream: string;

  /** Inserts or replaces a record and publishes a write even if the value is unchanged. */
  readonly put: <A>(kind: Kind<A>, record: A, requestId?: string) => Effect.Effect<void>;

  /**
   * Removes a record and its descendants, returning `false` if the record was absent.
   *
   * Only the named record gets a removal event. Readers that keep its
   * descendants must also follow the owner and discard them when it is removed.
   */
  readonly remove: <A>(kind: Kind<A>, id: string, requestId?: string) => Effect.Effect<boolean>;

  /** Publishes a custom event and retains it for replay. */
  readonly emit: (custom: Custom, requestId?: string) => Effect.Effect<void>;

  /** Looks up a record by kind and ID. */
  readonly get: <A>(kind: Kind<A>, id: string) => Effect.Effect<Option.Option<A>>;

  /** Lists records of this kind in unspecified order, optionally filtered by their direct owner. */
  readonly all: <A>(kind: Kind<A>, owner?: Owner) => Effect.Effect<ReadonlyArray<A>>;

  /**
   * Reads a consistent snapshot or resumes after the last cursor the reader processed.
   *
   * Pass `undefined` for a snapshot. Resume with the same filters that produced
   * the cursor. Changing filters requires a new snapshot.
   */
  readonly open: (cursor: string | undefined, filters?: Filters) => Effect.Effect<Opened<E>>;

  /** Discards all records and cursors without publishing individual removals. */
  readonly clear: Effect.Effect<void>;
}

/** A stored record, removal or custom event read during replay. */
interface EventRow {
  readonly sequence: number;
  readonly what: "record" | "tombstone" | "custom";
  readonly kind: string;
  readonly id: string;
  readonly time: string;
  readonly request_id: string | null;
  readonly run_id: string | null;
  readonly body: string | null;
}

/** The owner and run of a stored record. */
interface Ownership {
  readonly owner_kind: string | null;
  readonly owner_id: string | null;
  readonly run_id: string | null;
}

/** The range of cursors that can resume this stream. */
interface StreamPosition {
  readonly epoch: string;
  readonly last: number;
  /** The oldest sequence number from which replay is still complete. */
  readonly floor: number;
}

/** Returns whether `filters` select an event of this kind and run. */
export const matches = (
  filters: Filters | undefined,
  event: Pick<Written<unknown>, "kind" | "run">,
): boolean => {
  if (filters?.kinds !== undefined && !filters.kinds.includes(event.kind)) {
    return false;
  }
  if (filters?.run === undefined) return true;
  return event.kind !== "custom" && event.run === filters.run;
};

const matchesRow = (filters: Filters | undefined) => (row: Pick<EventRow, "kind" | "run_id">) =>
  matches(filters, { kind: row.kind, run: row.run_id ?? undefined });

// Owners must exist before their descendants and cannot change, so the chain is acyclic.
const makeDepthLookup = (rows: ReadonlyArray<Ownership & Pick<EventRow, "kind" | "id">>) => {
  const recordKey = (kind: string, id: string) => JSON.stringify([kind, id]);
  const owners = new Map(
    rows.map((row) => [
      recordKey(row.kind, row.id),
      row.owner_kind === null || row.owner_id === null
        ? undefined
        : recordKey(row.owner_kind, row.owner_id),
    ]),
  );
  const depth = (key: string): number => {
    const owner = owners.get(key);
    return owner === undefined ? 0 : 1 + depth(owner);
  };
  return (row: Pick<EventRow, "kind" | "id">) => depth(recordKey(row.kind, row.id));
};

const encodeCursor = (epoch: string, sequence: number) => `${epoch}-${sequence}`;

const encodeEvent = (epoch: string, row: EventRow): unknown => {
  const id = encodeCursor(epoch, row.sequence);
  const data =
    row.request_id === null ? { time: row.time } : { time: row.time, request_id: row.request_id };
  if (row.what === "tombstone") {
    return { event: `${row.kind}.removed`, id, data: { ...data, id: row.id } };
  }
  return {
    event: row.kind,
    id,
    data: { ...data, [row.kind]: JSON.parse(row.body ?? "null") },
  };
};

/** Creates any missing tables and indexes without changing existing streams. */
export const setup = Effect.gen(function* () {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  yield* Effect.all(
    [
      sql`
        CREATE TABLE IF NOT EXISTS host_streams (
          stream TEXT PRIMARY KEY,
          epoch TEXT NOT NULL,
          last INTEGER NOT NULL,
          floor INTEGER NOT NULL
        )
      `,
      sql`
        CREATE TABLE IF NOT EXISTS host_records (
          stream TEXT NOT NULL,
          kind TEXT NOT NULL,
          id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          time TEXT NOT NULL,
          request_id TEXT,
          run_id TEXT,
          owner_kind TEXT,
          owner_id TEXT,
          body TEXT NOT NULL,
          PRIMARY KEY (stream, kind, id)
        )
      `,
      sql`
        CREATE INDEX IF NOT EXISTS host_records_by_sequence
        ON host_records (stream, sequence)
      `,
      sql`
        CREATE INDEX IF NOT EXISTS host_records_by_owner
        ON host_records (stream, owner_kind, owner_id)
      `,
      sql`
        CREATE TABLE IF NOT EXISTS host_tombstones (
          stream TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          kind TEXT NOT NULL,
          id TEXT NOT NULL,
          time TEXT NOT NULL,
          request_id TEXT,
          run_id TEXT,
          PRIMARY KEY (stream, sequence)
        )
      `,
      sql`
        CREATE TABLE IF NOT EXISTS host_custom_events (
          stream TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          time TEXT NOT NULL,
          request_id TEXT,
          body TEXT NOT NULL,
          PRIMARY KEY (stream, sequence)
        )
      `,
    ],
    { discard: true },
  );
}).pipe(Effect.orDie);

/** Reads records of one kind across streams with the given name prefix. */
export const allInStreams = Effect.fnUntraced(function* <A>(kind: Kind<A>, prefix: string) {
  const client = yield* SqlClient.SqlClient;
  const sql = client.withoutTransforms();
  const rows = yield* sql<{ readonly body: string }>`
    SELECT body
    FROM host_records
    WHERE stream IN (
      SELECT stream
      FROM host_streams
      WHERE instr(stream, ${prefix}) = 1
    )
      AND kind = ${kind.name}
  `;

  return yield* Effect.forEach(rows, (row) => kind.decode(row.body));
}, Effect.orDie);

/**
 * Opens a SQLite record store for one stream.
 *
 * Run {@link setup} once per database. Stores with the same stream name
 * share records and cursors. Group related writes in `sql.withTransaction`
 * so readers see the entire change at once. Database failures are defects.
 *
 * `publish` receives events in write order after a transaction commits.
 * To preserve order across transactions, wait for publication to finish
 * before starting the next write.
 */
export const make = Effect.fnUntraced(function* <
  S extends Schema.ConstraintCodec<unknown, unknown>,
>(
  stream: string,
  options: {
    /** Decodes events for both live readers and readers catching up. */
    readonly events: S;
    /** Retains this many removals and this many custom events. Defaults to 2,000 each. */
    readonly historyLimit?: number | undefined;
    readonly publish: (written: Written<S["Type"]>) => Effect.Effect<void>;
  },
) {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const random = yield* SecureRandom.SecureRandom;
  const historyLimit = options.historyLimit ?? 2000;
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(options.events));
  const decodeEvent = (json: unknown): Effect.Effect<S["Type"]> => Effect.orDie(decode(json));

  // A new epoch invalidates old cursors when a cleared stream is reused.
  const newEpoch = Effect.map(random.randomBytes(16), Hex.encode);
  const now = Effect.map(DateTime.now, DateTime.formatIso);

  const atomic = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.orDie(sql.withTransaction(effect));

  const publish = Effect.fnUntraced(function* (epoch: string, row: EventRow) {
    yield* sql.afterCommit(
      options.publish({
        event: yield* decodeEvent(encodeEvent(epoch, row)),
        stream,
        sequence: row.sequence,
        kind: row.kind,
        run: row.run_id ?? undefined,
      }),
    );
  });

  // Another operation in the transaction may have created the stream
  // since the lookup. Reuse its epoch and advance only for a write.
  const startStream = Effect.fnUntraced(function* (increment: 0 | 1) {
    const [initial] = yield* sql<StreamPosition>`
      INSERT INTO host_streams (stream, epoch, last, floor)
      VALUES (${stream}, ${yield* newEpoch}, ${increment}, 0)
      ON CONFLICT (stream) DO UPDATE SET last = last + excluded.last
      RETURNING epoch, last, floor
    `;
    return initial;
  });

  const nextPosition = Effect.gen(function* () {
    const [current] = yield* sql<Pick<StreamPosition, "epoch" | "last">>`
      UPDATE host_streams
      SET last = last + 1
      WHERE stream = ${stream}
      RETURNING epoch, last
    `;
    const row = current ?? (yield* startStream(1));
    return { epoch: row.epoch, sequence: row.last };
  });

  // Once history is discarded, a cursor before the last discarded event
  // can only be answered with a fresh snapshot.
  const prune = Effect.fnUntraced(function* (table: "host_tombstones" | "host_custom_events") {
    const dropped = yield* sql<Pick<EventRow, "sequence">>`
      DELETE FROM ${sql(table)}
      WHERE stream = ${stream}
        AND sequence <= (
          SELECT sequence
          FROM ${sql(table)}
          WHERE stream = ${stream}
          ORDER BY sequence DESC
          LIMIT 1 OFFSET ${historyLimit}
        )
      RETURNING sequence
    `;
    if (dropped.length === 0) return;
    const floor = Math.max(...dropped.map((row) => row.sequence));
    yield* sql`
      UPDATE host_streams
      SET floor = MAX(floor, ${floor})
      WHERE stream = ${stream}
    `;
  });

  const getOwnerRun = Effect.fnUntraced(function* (owner: Owner) {
    const [row] = yield* sql<Pick<EventRow, "run_id" | "request_id">>`
      SELECT run_id, request_id
      FROM host_records
      WHERE stream = ${stream}
        AND kind = ${owner.kind}
        AND id = ${owner.id}
    `;
    if (row === undefined) {
      return yield* Effect.die(
        new Error(`The ${owner.kind} ${owner.id} is not stored, so it owns nothing`),
      );
    }
    return row;
  });

  const removeDescendants: (owner: Owner) => Effect.Effect<void, SqlError.SqlError> =
    Effect.fnUntraced(function* (owner) {
      const owned = yield* sql<Owner>`
        DELETE FROM host_records
        WHERE stream = ${stream}
          AND owner_kind = ${owner.kind}
          AND owner_id = ${owner.id}
        RETURNING kind, id
      `;
      yield* Effect.forEach(owned, removeDescendants, { discard: true });
    });

  const snapshot = Effect.fnUntraced(function* (filters: Filters | undefined) {
    const rows = yield* sql<
      Ownership & Pick<EventRow, "kind" | "id" | "request_id"> & { readonly body: string }
    >`
      SELECT r.kind, r.id, r.owner_kind, r.owner_id, r.run_id, r.body, run.request_id
      FROM host_records AS r
      LEFT JOIN host_records AS run
        ON run.stream = r.stream
        AND run.kind = 'run'
        AND run.id = r.run_id
        AND json_extract(run.body, '$.state.status') != 'completed'
      WHERE r.stream = ${stream}
      ORDER BY r.sequence
    `;
    // The sort is stable, so records at one depth stay in the order they
    // were last written.
    const depth = makeDepthLookup(rows);
    return yield* Effect.forEach(
      rows.filter(matchesRow(filters)).toSorted((a, b) => depth(a) - depth(b)),
      (row) => {
        const data = { [row.kind]: JSON.parse(row.body) };
        if (row.request_id !== null) {
          data.request_id = row.request_id;
        }
        return decodeEvent({ event: row.kind, data });
      },
    );
  });

  // A cursor outside this stream’s retained history requires a fresh snapshot.
  const replay = Effect.fnUntraced(function* (
    position: StreamPosition,
    cursor: string,
    filters: Filters | undefined,
  ) {
    const match = /^([^-]+)-(\d+)$/.exec(cursor);
    if (!match || match[1] !== position.epoch) return Option.none();
    const after = Number(match[2]);
    if (after < position.floor || after > position.last) return Option.none();
    const rows = yield* sql<EventRow>`
      SELECT sequence, 'record' AS what, kind, id,
        time, request_id, run_id, body
      FROM host_records
      WHERE stream = ${stream}
        AND sequence > ${after}

      UNION ALL

      SELECT sequence, 'tombstone' AS what, kind, id,
        time, request_id, run_id, NULL AS body
      FROM host_tombstones
      WHERE stream = ${stream}
        AND sequence > ${after}

      UNION ALL

      SELECT sequence, 'custom' AS what, 'custom' AS kind, '' AS id,
        time, request_id, NULL AS run_id, body
      FROM host_custom_events
      WHERE stream = ${stream}
        AND sequence > ${after}
      ORDER BY sequence
    `;
    return Option.some(
      yield* Effect.forEach(rows.filter(matchesRow(filters)), (row) =>
        decodeEvent(encodeEvent(position.epoch, row)),
      ),
    );
  });

  const records: Interface<S["Type"]> = {
    stream,
    put: Effect.fn("Records.put")(function* (kind, record, requestId) {
      const body = yield* kind.encode(record);
      const id = kind.id(record);
      const owner = kind.owner?.(record);
      let run = kind.run?.(record) ?? null;
      let request = requestId ?? null;
      if (owner) {
        const parent = yield* getOwnerRun(owner);
        run = parent.run_id;
        if (run !== null) {
          request ??= parent.request_id;
        }
      }
      const position = yield* nextPosition;
      const time = yield* now;
      // Readers rely on stable ownership and run membership. SQLite's IS
      // treats two NULL values as equal when comparing unowned records.
      const [stored] = yield* sql<{ id: string }>`
        INSERT INTO host_records (
          stream, kind, id, sequence, time, request_id,
          run_id, owner_kind, owner_id, body
        ) VALUES (
          ${stream}, ${kind.name}, ${id}, ${position.sequence}, ${time}, ${request},
          ${run}, ${owner?.kind ?? null}, ${owner?.id ?? null}, ${body}
        )
        ON CONFLICT (stream, kind, id) DO UPDATE SET
          sequence = excluded.sequence,
          time = excluded.time,
          request_id = excluded.request_id,
          body = excluded.body
        WHERE owner_kind IS excluded.owner_kind
          AND owner_id IS excluded.owner_id
          AND run_id IS excluded.run_id
        RETURNING id
      `;
      if (stored === undefined) {
        return yield* Effect.die(
          new Error(`The ${kind.name} ${id} cannot change its owner or its run`),
        );
      }
      return yield* publish(position.epoch, {
        sequence: position.sequence,
        what: "record",
        kind: kind.name,
        id,
        time,
        request_id: request,
        run_id: run,
        body,
      });
    }, atomic),

    remove: Effect.fn("Records.remove")(function* (kind, id, requestId) {
      const [row] = yield* sql<Pick<EventRow, "run_id" | "request_id">>`
        DELETE FROM host_records
        WHERE stream = ${stream}
          AND kind = ${kind.name}
          AND id = ${id}
        RETURNING run_id, request_id
      `;
      if (row === undefined) return false;
      yield* removeDescendants({ kind: kind.name, id });
      let request = requestId ?? null;
      if (row.run_id !== null) {
        request ??= row.request_id;
      }
      const position = yield* nextPosition;
      const time = yield* now;
      yield* sql`
        INSERT INTO host_tombstones (
          stream, sequence, kind, id,
          time, request_id, run_id
        ) VALUES (
          ${stream}, ${position.sequence}, ${kind.name}, ${id},
          ${time}, ${request}, ${row.run_id}
        )
      `;
      yield* prune("host_tombstones");
      yield* publish(position.epoch, {
        sequence: position.sequence,
        what: "tombstone",
        kind: kind.name,
        id,
        time,
        request_id: request,
        run_id: row.run_id,
        body: null,
      });
      return true;
    }, atomic),

    emit: Effect.fn("Records.emit")(function* (custom, requestId) {
      const body = JSON.stringify(custom);
      const request = requestId ?? null;
      const position = yield* nextPosition;
      const time = yield* now;
      yield* sql`
        INSERT INTO host_custom_events (
          stream, sequence, time, request_id, body
        ) VALUES (${stream}, ${position.sequence}, ${time}, ${request}, ${body})
      `;
      yield* prune("host_custom_events");
      yield* publish(position.epoch, {
        sequence: position.sequence,
        what: "custom",
        kind: "custom",
        id: "",
        time,
        request_id: request,
        run_id: null,
        body,
      });
    }, atomic),

    get: Effect.fn("Records.get")(function* (kind, id) {
      const [row] = yield* sql<{ readonly body: string }>`
        SELECT body
        FROM host_records
        WHERE stream = ${stream}
          AND kind = ${kind.name}
          AND id = ${id}
      `;
      if (row === undefined) return Option.none();
      return Option.some(yield* kind.decode(row.body));
    }, Effect.orDie),

    all: Effect.fn("Records.all")(function* (kind, owner) {
      const ownerFilter = owner
        ? sql`AND owner_kind = ${owner.kind} AND owner_id = ${owner.id}`
        : sql``;
      const rows = yield* sql<{ readonly body: string }>`
        SELECT body
        FROM host_records
        WHERE stream = ${stream}
          AND kind = ${kind.name}
          ${ownerFilter}
      `;
      return yield* Effect.forEach(rows, (row) => kind.decode(row.body));
    }, Effect.orDie),

    // One transaction, so that the events and the position agree.
    open: Effect.fn("Records.open")(function* (cursor, filters) {
      const [current] = yield* sql<StreamPosition>`
        SELECT epoch, last, floor
        FROM host_streams
        WHERE stream = ${stream}
      `;
      const position = current ?? (yield* startStream(0));
      const ready = yield* decodeEvent({
        event: "ready",
        id: encodeCursor(position.epoch, position.last),
        data: {},
      });
      const resumed =
        cursor === undefined ? Option.none() : yield* replay(position, cursor, filters);
      if (Option.isSome(resumed)) {
        return { events: [...resumed.value, ready], sequence: position.last };
      }
      const reset = cursor === undefined ? [] : [yield* decodeEvent({ event: "reset", data: {} })];
      return {
        events: [...reset, ...(yield* snapshot(filters)), ready],
        sequence: position.last,
      };
    }, atomic),

    clear: atomic(
      Effect.gen(function* () {
        yield* sql`DELETE FROM host_records WHERE stream = ${stream}`;
        yield* sql`DELETE FROM host_tombstones WHERE stream = ${stream}`;
        yield* sql`DELETE FROM host_custom_events WHERE stream = ${stream}`;
        yield* sql`DELETE FROM host_streams WHERE stream = ${stream}`;
      }),
    ),
  };
  return records;
});
