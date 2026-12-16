import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Arbitrary, Cause, DateTime, Effect, Exit, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import * as Vitest from "vite-plus/test";

import * as Records from "../src/Records.ts";

const it = EffectVitest.makeMethods(Vitest.it);

/** An in-memory database, which each test builds for itself. */
const database = Layer.effectDiscard(Records.setup).pipe(
  Layer.provideMerge(
    Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), SecureRandom.layerWebCrypto),
  ),
);

// Three kinds, each owned by the one before it. A folder may belong to a run.

const Folder = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  run: Schema.optionalKey(Schema.String),
});
const Note = Schema.Struct({
  id: Schema.String,
  folder: Schema.String,
  text: Schema.String,
});
const Comment = Schema.Struct({
  id: Schema.String,
  note: Schema.String,
  text: Schema.String,
});

const Folders = Records.kind("folder", Folder, {
  id: (folder) => folder.id,
  run: (folder) => folder.run,
});
const Notes = Records.kind("note", Note, {
  id: (note) => note.id,
  owner: (note) => ({ kind: "folder", id: note.folder }),
});
const Comments = Records.kind("comment", Comment, {
  id: (comment) => comment.id,
  owner: (comment) => ({ kind: "note", id: comment.note }),
});

// The events of a stream of those kinds, in the host protocol's envelope.

const cursor = Schema.optionalKey(Schema.String);
const envelope = {
  request_id: Schema.optionalKey(Schema.String),
  time: Schema.optionalKey(Schema.String),
};
const Events = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("folder"),
    id: cursor,
    data: Schema.Struct({ ...envelope, folder: Folder }),
  }),
  Schema.Struct({
    event: Schema.Literal("note"),
    id: cursor,
    data: Schema.Struct({ ...envelope, note: Note }),
  }),
  Schema.Struct({
    event: Schema.Literal("comment"),
    id: cursor,
    data: Schema.Struct({ ...envelope, comment: Comment }),
  }),
  Schema.Struct({
    event: Schema.Literals(["folder.removed", "note.removed", "comment.removed"]),
    id: cursor,
    data: Schema.Struct({ ...envelope, id: Schema.String }),
  }),
  Schema.Struct({
    event: Schema.Literal("custom"),
    id: cursor,
    data: Schema.Struct({
      ...envelope,
      custom: Schema.Struct({ type: Schema.String, data: Schema.Json }),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("ready"),
    id: Schema.String,
    data: Schema.Struct(envelope),
  }),
  Schema.Struct({
    event: Schema.Literal("reset"),
    id: cursor,
    data: Schema.Struct(envelope),
  }),
]);
type Event = typeof Events.Type;

const cursorOf = (event: Event) => {
  if (event.id === undefined) throw new Error("The event has no cursor");
  return event.id;
};

interface TestStore {
  readonly records: Records.Interface<Event>;
  readonly published: Array<Records.Written<Event>>;
}

const makeStore = Effect.fnUntraced(function* (options?: {
  readonly name?: string;
  readonly historyLimit?: number;
}) {
  const published: Array<Records.Written<Event>> = [];
  const records = yield* Records.make(options?.name ?? "stream", {
    events: Events,
    historyLimit: options?.historyLimit,
    publish: (written) =>
      Effect.sync(() => {
        published.push(written);
      }),
  });
  return { records, published };
});

const stream = Effect.map(makeStore(), (store) => store.records);

const last = (store: TestStore) => {
  const written = store.published.at(-1);
  if (written === undefined) throw new Error("Nothing was published");
  return written.event;
};

/** Reads a snapshot without its final `ready` event. */
const snapshot = (records: Records.Interface<Event>, filters?: Records.Filters) =>
  Effect.map(records.open(undefined, filters), (opened) => opened.events.slice(0, -1));

/** Returns the cursor at the end of the current snapshot. */
const cursorNow = (records: Records.Interface<Event>) =>
  Effect.map(records.open(undefined), (opened) => {
    const ready = opened.events.at(-1);
    if (ready === undefined) throw new Error("The stream did not open");
    return cursorOf(ready);
  });

/** Returns the replayed events, or `None` when the reader must start over. */
const replay = (records: Records.Interface<Event>, cursor: string, filters?: Records.Filters) =>
  Effect.map(records.open(cursor, filters), (opened) => {
    const events = opened.events.slice(0, -1);
    return events[0]?.event === "reset" ? Option.none() : Option.some(events);
  });

// The generated IDs encode ownership. Removing folder 1 also removes 1.a
// and 1.a.c, even if the parent arrives after its children on replay.
const view = (events: ReadonlyArray<Event>) => {
  const records = new Map<string, unknown>();
  const customs: string[] = [];
  for (const { event, data } of events) {
    switch (event) {
      case "folder":
        records.set(data.folder.id, data.folder);
        break;
      case "note":
        records.set(data.note.id, data.note);
        break;
      case "comment":
        records.set(data.comment.id, data.comment);
        break;
      case "custom":
        customs.push(data.custom.type);
        break;
      case "folder.removed":
      case "note.removed":
      case "comment.removed":
        for (const id of records.keys()) {
          if (id === data.id || id.startsWith(data.id + ".")) records.delete(id);
        }
        break;
    }
  }
  return { records, customs };
};

// A reader that selects a kind has to select the kind that owns it, to be
// told when the owner is removed. Every filter here does.
const readers: ReadonlyArray<Records.Filters | undefined> = [
  undefined,
  { kinds: ["folder"] },
  { kinds: ["folder", "note"] },
  { kinds: ["custom"] },
  { run: "r1" },
  { kinds: ["folder", "note", "comment"], run: "r2" },
];

const FolderId = Schema.Literals(["1", "2", "3"]);
const Slot = Schema.Literals(["a", "b"]);
const Text = Schema.Literals(["x", "y"]);

/**
 * One step of a stream's history.
 *
 * A record's id fixes its owner and its run, since neither may change.
 */
const Step = Schema.Union([
  Schema.Struct({ do: Schema.Literal("folder"), folder: FolderId, text: Text }),
  Schema.Struct({
    do: Schema.Literal("note"),
    folder: FolderId,
    slot: Slot,
    text: Text,
  }),
  Schema.Struct({
    do: Schema.Literal("comment"),
    folder: FolderId,
    slot: Slot,
    text: Text,
  }),
  Schema.Struct({
    do: Schema.Literal("remove"),
    kind: Schema.Literals(["folder", "note", "comment"]),
    folder: FolderId,
    slot: Slot,
  }),
  Schema.Struct({
    do: Schema.Literal("emit"),
    type: Schema.Literals(["a.b", "c.d"]),
  }),
  Schema.Struct({ do: Schema.Literal("mark") }),
]);

const folderRuns: Record<string, string | undefined> = {
  "1": "r1",
  "2": "r2",
};
const noteId = (step: { folder: string; slot: string }) => `${step.folder}.${step.slot}`;
const commentId = (step: { folder: string; slot: string }) => `${noteId(step)}.c`;

/** The longest history the property generates. */
const size = 80;

it.layer(database, { buildPerTest: true })((it) => {
  // The layer is built for each history, so no two share a database.
  it.effect.prop(
    "replay reconstructs the same state as following every live event",
    {
      // No minimum length, so that a failing history can shrink.
      steps: Arbitrary.array(Arbitrary.schema(Step), { maxLength: size }),
      historyLimit: Schema.Literals([0, 1, 2, 1000]),
    },
    (given) =>
      Effect.gen(function* () {
        const { records, published } = yield* makeStore({ historyLimit: given.historyLimit });
        const marks = [{ cursor: yield* cursorNow(records), sequence: 0 }];
        for (const step of given.steps) {
          const before = published.length;
          switch (step.do) {
            case "mark":
              marks.push({
                cursor: yield* cursorNow(records),
                sequence: published.at(-1)?.sequence ?? 0,
              });
              continue;
            case "folder": {
              const run = folderRuns[step.folder];
              yield* records.put(
                Folders,
                {
                  id: step.folder,
                  name: step.text,
                  ...(run === undefined ? {} : { run }),
                },
                step.text === "x" ? "key" : undefined,
              );
              break;
            }
            case "note":
              if (Option.isNone(yield* records.get(Folders, step.folder))) continue;
              yield* records.put(Notes, { id: noteId(step), folder: step.folder, text: step.text });
              break;
            case "comment":
              if (Option.isNone(yield* records.get(Notes, noteId(step)))) continue;
              yield* records.put(Comments, {
                id: commentId(step),
                note: noteId(step),
                text: step.text,
              });
              break;
            case "remove":
              yield* step.kind === "folder"
                ? records.remove(Folders, step.folder, "key")
                : step.kind === "note"
                  ? records.remove(Notes, noteId(step))
                  : records.remove(Comments, commentId(step));
              break;
            case "emit":
              yield* records.emit(
                { type: step.type, data: null },
                step.type === "a.b" ? "key" : undefined,
              );
              break;
          }
          // Descendants and removals inherit the folder's run.
          for (const written of published.slice(before)) {
            Vitest.expect(written.run).toBe(
              step.do === "emit" ? undefined : folderRuns[step.folder],
            );
            Vitest.expect(written.stream).toBe(records.stream);
            Vitest.expect(written.kind).toBe(written.event.event.replace(/\.removed$/, ""));
          }
        }

        const lastSequence = published.at(-1)?.sequence ?? 0;

        // Removals and custom events each have their own retention limit.
        const expired = -given.historyLimit - 1;
        const dropped = Math.max(
          published.filter((written) => written.event.event.endsWith(".removed")).at(expired)
            ?.sequence ?? 0,
          published.filter((written) => written.kind === "custom").at(expired)?.sequence ?? 0,
        );
        const end = yield* cursorNow(records);
        for (const filters of readers) {
          const reader = JSON.stringify(filters ?? {});
          const selected = published.filter((written) => Records.matches(filters, written));
          const sent = new Map(selected.map(({ event }) => [cursorOf(event), event]));
          const whole = view([...sent.values()]);

          // A reader with no cursor is opened with a snapshot and `ready`.
          const fresh = yield* records.open(undefined, filters);
          const snapshot = fresh.events.slice(0, -1);
          Vitest.expect(fresh.events.at(-1), `open for ${reader}`).toEqual({
            event: "ready",
            id: end,
            data: {},
          });
          Vitest.expect(fresh.sequence, `open for ${reader}`).toEqual(lastSequence);
          // A snapshot holds the same records, and its events have no cursor
          // and no time.
          Vitest.expect(view(snapshot).records, `snapshot for ${reader}`).toEqual(whole.records);
          Vitest.expect(
            snapshot.filter((event) => event.id !== undefined || event.data.time !== undefined),
            `snapshot for ${reader}`,
          ).toEqual([]);

          for (const mark of marks) {
            const resume = `resume from ${mark.cursor} for ${reader}`;
            const opened = yield* records.open(mark.cursor, filters);
            Vitest.expect(opened.events.at(-1), resume).toEqual(fresh.events.at(-1));
            Vitest.expect(opened.sequence, resume).toEqual(lastSequence);
            const events = opened.events.slice(0, -1);
            // A cursor is refused exactly when something it needs was dropped.
            const refused = events[0]?.event === "reset";
            Vitest.expect(refused, resume).toBe(mark.sequence < dropped);
            // A reader that is refused is sent a reset and a snapshot.
            if (refused) {
              Vitest.expect(events, resume).toEqual([{ event: "reset", data: {} }, ...snapshot]);
              continue;
            }
            const seen = selected.filter((written) => written.sequence <= mark.sequence);
            Vitest.expect(
              view([...seen.map((written) => written.event), ...events]),
              resume,
            ).toEqual(whole);
            // Every replayed event must match one the reader was sent live.
            Vitest.expect(events, resume).toEqual(events.map((event) => sent.get(cursorOf(event))));
            // The cursor of each event resumes after that event.
            for (const [index, event] of events.entries()) {
              Vitest.expect(
                yield* replay(records, cursorOf(event), filters),
                `${resume}, then from ${cursorOf(event)}`,
              ).toEqual(Option.some(events.slice(index + 1)));
            }
          }
        }
      }),
    // An array is never longer than the size, which is 10 unless it is set.
    // The histories take seconds to check, and longer when coverage is on.
    { arbitrary: { runs: 300, size }, timeout: 30_000 },
  );

  it.effect("writes, custom events and removals follow the protocol schema", () =>
    Effect.gen(function* () {
      const Consoles = Records.kind("console", Schemas.Console, {
        id: (console) => console.id,
      });
      type StreamEvent = typeof Experimental.Notebook.StreamEvent.Type;
      const published: Array<StreamEvent> = [];
      const records = yield* Records.make("notebook/n", {
        events: Experimental.Notebook.StreamEvent,
        publish: (written) =>
          Effect.sync(() => {
            published.push(written.event);
          }),
      });
      const console = yield* Schema.decodeUnknownEffect(Schemas.Console)({
        id: "k",
        execution_id: "e",
        seq: 0,
        content: { kind: "text", stream: "stdout", text: "hello" },
      });
      const cursor = Vitest.expect.any(String);
      const ready = { event: "ready", id: cursor, data: {} };
      const start = (yield* records.open(undefined)).events.at(-1)?.id ?? "";
      const time = DateTime.formatIso(yield* DateTime.now);

      yield* records.put(Consoles, console, "key");
      const put = published.at(-1);
      Vitest.expect(put).toEqual({
        event: "console",
        id: cursor,
        data: { console, time, request_id: "key" },
      });
      Vitest.expect((yield* records.open(start)).events).toEqual([put, ready]);
      Vitest.expect((yield* records.open(undefined)).events).toEqual([
        { event: "console", data: { console } },
        ready,
      ]);

      yield* records.emit({ type: "a.b", data: { n: 1 } }, "key2");
      const custom = published.at(-1);
      Vitest.expect(custom).toEqual({
        event: "custom",
        id: cursor,
        data: {
          custom: { type: "a.b", data: { n: 1 } },
          time,
          request_id: "key2",
        },
      });

      yield* records.remove(Consoles, "k", "key3");
      const removed = published.at(-1);
      Vitest.expect(removed).toEqual({
        event: "console.removed",
        id: cursor,
        data: { id: "k", time, request_id: "key3" },
      });
      // The record is gone, so only the custom event and the removal remain.
      Vitest.expect((yield* records.open(start)).events).toEqual([custom, removed, ready]);
      Vitest.expect((yield* records.open(undefined)).events).toEqual([ready]);
    }),
  );

  it.effect("each event carries the time of its write", () =>
    Effect.gen(function* () {
      const store = yield* makeStore();
      const records = store.records;
      const start = yield* cursorNow(records);
      yield* records.put(Folders, { id: "1", name: "x" });
      yield* TestClock.adjust("1 second");
      yield* records.put(Folders, { id: "1", name: "y" });
      const put = last(store);
      yield* TestClock.adjust("1 second");
      yield* records.emit({ type: "a.b", data: null });
      const custom = last(store);
      yield* TestClock.adjust("1 second");
      yield* records.put(Folders, { id: "2", name: "x" });
      yield* records.remove(Folders, "2");
      const removed = last(store);

      Vitest.expect([put, custom, removed].map((event) => event.data.time)).toEqual([
        "1970-01-01T00:00:01.000Z",
        "1970-01-01T00:00:02.000Z",
        "1970-01-01T00:00:03.000Z",
      ]);
      // A resume reports when each event was written, not when it is read.
      yield* TestClock.adjust("1 second");
      Vitest.expect(yield* replay(records, start)).toEqual(Option.some([put, custom, removed]));
    }),
  );

  it.effect("snapshot and replay return the latest records in write order", () =>
    Effect.gen(function* () {
      const store = yield* makeStore();
      const records = store.records;
      const start = yield* cursorNow(records);
      yield* records.put(Folders, { id: "1", name: "x" });
      yield* records.put(Folders, { id: "2", name: "x" });
      yield* records.put(Folders, { id: "1", name: "y" });

      const events = Option.getOrThrow(yield* replay(records, start));
      Vitest.expect(events).toEqual(store.published.slice(1).map((written) => written.event));
      Vitest.expect(yield* snapshot(records)).toEqual([
        { event: "folder", data: { folder: { id: "2", name: "x" } } },
        { event: "folder", data: { folder: { id: "1", name: "y" } } },
      ]);
    }),
  );

  it.effect("a snapshot lists a record after the record that owns it", () =>
    Effect.gen(function* () {
      const records = yield* stream;
      yield* records.put(Folders, { id: "1", name: "x" });
      yield* records.put(Notes, { id: "1.a", folder: "1", text: "x" });
      yield* records.put(Comments, { id: "1.a.c", note: "1.a", text: "x" });
      // Each owner is now written later than what it owns.
      yield* records.put(Notes, { id: "1.a", folder: "1", text: "y" });
      yield* records.put(Folders, { id: "1", name: "y" });

      Vitest.expect((yield* snapshot(records)).map((event) => event.event)).toEqual([
        "folder",
        "note",
        "comment",
      ]);
    }),
  );

  it.effect("removing a record removes what it owns, with one event", () =>
    Effect.gen(function* () {
      const store = yield* makeStore();
      const records = store.records;
      yield* records.put(Folders, { id: "1", name: "x" });
      yield* records.put(Folders, { id: "2", name: "x" });
      yield* records.put(Notes, { id: "1.a", folder: "1", text: "x" });
      yield* records.put(Notes, { id: "2.a", folder: "2", text: "x" });
      yield* records.put(Comments, { id: "1.a.c", note: "1.a", text: "x" });
      const before = yield* cursorNow(records);
      const published = store.published.length;

      Vitest.expect(yield* records.remove(Folders, "1")).toBe(true);

      Vitest.expect(store.published.length).toBe(published + 1);
      Vitest.expect(last(store).event).toBe("folder.removed");
      Vitest.expect(yield* replay(records, before)).toEqual(Option.some([last(store)]));
      Vitest.expect(yield* records.get(Notes, "1.a")).toEqual(Option.none());
      Vitest.expect(yield* records.get(Comments, "1.a.c")).toEqual(Option.none());
      Vitest.expect(yield* records.all(Notes)).toEqual([{ id: "2.a", folder: "2", text: "x" }]);
    }),
  );

  it.effect("removing a record that is not stored writes nothing", () =>
    Effect.gen(function* () {
      const store = yield* makeStore();
      const records = store.records;
      const before = yield* cursorNow(records);

      Vitest.expect(yield* records.remove(Folders, "1")).toBe(false);

      Vitest.expect(store.published).toEqual([]);
      Vitest.expect(yield* cursorNow(records)).toBe(before);
    }),
  );

  it.effect("a record cannot be stored before its owner", () =>
    Effect.gen(function* () {
      const records = yield* stream;
      const exit = yield* Effect.exit(records.put(Notes, { id: "1.a", folder: "1", text: "x" }));
      Vitest.assert(Exit.isFailure(exit));
      Vitest.expect(Cause.hasDies(exit.cause)).toBe(true);
      Vitest.expect(yield* records.get(Notes, "1.a")).toEqual(Option.none());
    }),
  );

  it.effect("a record cannot move to another owner or another run", () =>
    Effect.gen(function* () {
      const records = yield* stream;
      yield* records.put(Folders, { id: "1", name: "x", run: "r1" });
      yield* records.put(Folders, { id: "2", name: "x" });
      yield* records.put(Notes, { id: "n", folder: "1", text: "x" });

      const before = yield* cursorNow(records);
      const moved = yield* Effect.exit(records.put(Notes, { id: "n", folder: "2", text: "x" }));
      const changedRun = yield* Effect.exit(
        records.put(Folders, { id: "1", name: "x", run: "r2" }),
      );

      Vitest.assert(Exit.isFailure(moved));
      Vitest.expect(Cause.hasDies(moved.cause)).toBe(true);
      Vitest.assert(Exit.isFailure(changedRun));
      Vitest.expect(Cause.hasDies(changedRun.cause)).toBe(true);
      Vitest.expect(yield* cursorNow(records)).toBe(before);
      Vitest.expect(yield* records.get(Notes, "n")).toEqual(
        Option.some({ id: "n", folder: "1", text: "x" }),
      );
    }),
  );

  it.effect("rollback preserves the cursor and records and publishes nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { records, published } = yield* makeStore();
      yield* records.put(Folders, { id: "1", name: "x" });
      const before = yield* cursorNow(records);

      const exit = yield* Effect.exit(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* records.put(Folders, { id: "2", name: "x" });
            yield* records.remove(Folders, "1");
            yield* records.emit({ type: "a.b", data: null });
            return yield* Effect.fail("stop");
          }),
        ),
      );
      // The writes succeeded, and only the last step failed.
      Vitest.expect(exit).toEqual(Exit.fail("stop"));
      Vitest.expect(published).toHaveLength(1);

      Vitest.expect(yield* cursorNow(records)).toBe(before);
      Vitest.expect(yield* replay(records, before)).toEqual(Option.some([]));
      Vitest.expect(yield* records.all(Folders)).toEqual([{ id: "1", name: "x" }]);
    }),
  );

  it.effect("a write that fails stores nothing", () =>
    Effect.gen(function* () {
      const records = yield* stream;
      // The stream has no event for a record of this kind.
      const Tags = Records.kind("tag", Folder, { id: (tag) => tag.id });
      const before = yield* cursorNow(records);

      const exit = yield* Effect.exit(records.put(Tags, { id: "t", name: "x" }));

      Vitest.assert(Exit.isFailure(exit));
      Vitest.expect(yield* records.get(Tags, "t")).toEqual(Option.none());
      Vitest.expect(yield* cursorNow(records)).toBe(before);
    }),
  );

  it.effect("a second instance continues where the first stopped", () =>
    Effect.gen(function* () {
      const first = yield* makeStore();
      yield* first.records.put(Folders, { id: "1", name: "x" });
      const before = yield* cursorNow(first.records);

      yield* Records.setup;
      const second = yield* makeStore();
      yield* second.records.put(Folders, { id: "2", name: "x" });

      const put = Option.some([last(second)]);
      Vitest.expect(yield* replay(second.records, before)).toEqual(put);
      Vitest.expect(yield* replay(first.records, before)).toEqual(put);
    }),
  );

  it.effect("publication waits for commit and preserves write order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* makeStore();
      const records = store.records;

      const during = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* records.put(Folders, { id: "1", name: "x", run: "r1" });
          yield* records.put(Notes, { id: "1.a", folder: "1", text: "x" });
          yield* records.emit({ type: "a.b", data: null });
          yield* records.remove(Notes, "1.a");
          return store.published.length;
        }),
      );
      // Nothing is published until the transaction has committed.
      Vitest.expect(during).toBe(0);
      Vitest.expect(store.published.map((written) => written.event.event)).toEqual([
        "folder",
        "note",
        "custom",
        "note.removed",
      ]);
    }),
  );

  it.effect("get and all leave an empty stream untouched", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The database now refuses every write.
      yield* sql`PRAGMA query_only = ON`;

      const records = yield* stream;

      Vitest.expect(yield* records.get(Folders, "1")).toEqual(Option.none());
      Vitest.expect(yield* records.all(Folders)).toEqual([]);
    }),
  );

  it.effect("run filters include the records of descendants", () =>
    Effect.gen(function* () {
      const store = yield* makeStore();
      const records = store.records;
      yield* records.put(Folders, { id: "1", name: "x", run: "r1" });
      yield* records.put(Folders, { id: "2", name: "x", run: "r2" });
      yield* records.put(Folders, { id: "3", name: "x" });
      yield* records.put(Notes, { id: "1.a", folder: "1", text: "x" });
      yield* records.put(Notes, { id: "2.a", folder: "2", text: "x" });
      yield* records.emit({ type: "a.b", data: null });
      const reader = { run: "r1" };

      // A record belongs to the run of the record that owns it, and a custom
      // event belongs to no run.
      Vitest.expect(yield* snapshot(records, reader)).toEqual([
        {
          event: "folder",
          data: { folder: { id: "1", name: "x", run: "r1" } },
        },
        {
          event: "note",
          data: { note: { id: "1.a", folder: "1", text: "x" } },
        },
      ]);
      Vitest.expect(
        store.published
          .filter((written) => Records.matches(reader, written))
          .map((written) => written.event.event),
      ).toEqual(["folder", "note"]);
    }),
  );

  it.effect("kind filters include removal events", () =>
    Effect.gen(function* () {
      const store = yield* makeStore();
      const records = store.records;
      yield* records.put(Folders, { id: "1", name: "x" });
      yield* records.put(Notes, { id: "1.a", folder: "1", text: "x" });
      yield* records.emit({ type: "a.b", data: null });
      yield* records.put(Folders, { id: "2", name: "x" });
      yield* records.remove(Folders, "2");
      const sent = (reader: Records.Filters) =>
        store.published
          .filter((written) => Records.matches(reader, written))
          .map((written) => written.event.event);

      Vitest.expect(sent({ kinds: ["folder"] })).toEqual(["folder", "folder", "folder.removed"]);
      Vitest.expect(sent({ kinds: ["note", "custom"] })).toEqual(["note", "custom"]);
      Vitest.expect(yield* snapshot(records, { kinds: ["note"] })).toEqual([
        {
          event: "note",
          data: { note: { id: "1.a", folder: "1", text: "x" } },
        },
      ]);
    }),
  );

  it.effect("streams in one database do not see each other", () =>
    Effect.gen(function* () {
      const a = yield* makeStore({ name: "a" });
      const b = yield* makeStore({ name: "b" });
      const start = yield* cursorNow(b.records);
      yield* a.records.put(Folders, { id: "1", name: "a" });
      yield* b.records.put(Folders, { id: "1", name: "b" });

      // The same kind and id name different records, and each stream has
      // its own cursors.
      Vitest.expect(yield* a.records.get(Folders, "1")).toEqual(
        Option.some({ id: "1", name: "a" }),
      );
      Vitest.expect(yield* replay(a.records, start)).toEqual(Option.none());

      yield* a.records.remove(Folders, "1");
      yield* a.records.clear;
      Vitest.expect(yield* replay(b.records, start)).toEqual(Option.some([last(b)]));
    }),
  );

  it.effect("clearing a stream invalidates its cursors", () =>
    Effect.gen(function* () {
      const records = yield* stream;
      const start = yield* cursorNow(records);
      yield* records.put(Folders, { id: "1", name: "x" });
      const before = yield* cursorNow(records);

      yield* records.clear;

      Vitest.expect(yield* replay(records, start)).toEqual(Option.none());
      Vitest.expect(yield* replay(records, before)).toEqual(Option.none());
      Vitest.expect(yield* snapshot(records)).toEqual([]);
      Vitest.expect(yield* replay(records, yield* cursorNow(records))).toEqual(Option.some([]));
    }),
  );

  it.effect("invalid, foreign and future cursors require a reset", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const records = yield* stream;
      yield* records.put(Folders, { id: "1", name: "x" });
      const other = yield* makeStore({ name: "other" });
      yield* other.records.put(Folders, { id: "1", name: "x" });
      // A cursor from a write that was rolled back is ahead of the stream,
      // as one is after a database is restored from an older copy.
      const ahead = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* records.put(Folders, { id: "2", name: "x" });
            return yield* Effect.fail(yield* cursorNow(records));
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die), Effect.flip);

      const foreign = yield* cursorNow(other.records);
      for (const cursor of ["", "nonsense", foreign, ahead]) {
        Vitest.expect(yield* replay(records, cursor), cursor).toEqual(Option.none());
      }
    }),
  );
});
