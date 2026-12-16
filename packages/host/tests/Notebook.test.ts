import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import type * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Cause, Effect, Exit, Fiber, Layer, Queue, Result, Schema, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import * as Vitest from "vite-plus/test";

import { Catalog, Notebook } from "../src/index.ts";

const it = EffectVitest.makeMethods(Vitest.it);

/** An in-memory database and the other services the handlers need. */
const layerDatabase = Layer.mergeAll(
  SqliteClient.layer({ filename: ":memory:" }),
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
);

// The catalog and the notebook handlers share one database per test.
const layerClients = Layer.merge(Catalog.layer, Notebook.layer).pipe(
  Layer.provideMerge(layerDatabase),
);

type Client = typeof Notebook.Client.Service;

type NotebookId = typeof Schemas.NotebookId.Type;
const missingId = Schemas.NotebookId.make("missing");

type Event = typeof Experimental.Notebook.StreamEvent.Type;

/** Formats events for snapshots, omitting timestamps and cursors that vary across runs. */
const lines = (events: ReadonlyArray<Event>) =>
  events
    .map((event) => {
      const requestKey = event.data.request_id === undefined ? "" : ` (${event.data.request_id})`;
      switch (event.event) {
        case "notebook":
          return `notebook ${event.data.notebook.name}${requestKey}`;
        case "notebook.removed":
          return `notebook.removed ${event.data.id}${requestKey}`;
        case "cell":
          return `cell ${event.data.cell.id} v${event.data.cell.version}${requestKey}`;
        case "cell.removed":
          return `cell.removed ${event.data.id}${requestKey}`;
        case "document":
          return `document v${event.data.document.version} [${event.data.document.order.join(", ")}]${requestKey}`;
        default:
          return event.event;
      }
    })
    .join("\n");

/** Collects a snapshot or replay through the `ready` event. */
const readInitialEvents = (notebook: Client, payload: Parameters<Client["Events"]>[0]) =>
  notebook.Events(payload).pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.runCollect,
  );

/** Returns the cursor of a notebook's stream. */
const cursor = (notebook: Client, id: NotebookId) =>
  Effect.map(readInitialEvents(notebook, { id }), (events) => {
    const ready = events.at(-1);
    if (ready?.id === undefined) throw new Error("The stream has no cursor");
    return ready.id;
  });

/** Formats the events replayed after `cursor`, excluding `ready`. */
const since = (notebook: Client, id: NotebookId, cursor: string) =>
  Effect.map(readInitialEvents(notebook, { id, cursor }), (events) => lines(events.slice(0, -1)));

// A one-element queue lets tests pause a reader until the host's buffer fills.
const connect = (notebook: Client, payload: Parameters<Client["Events"]>[0]) =>
  Stream.toQueue(notebook.Events(payload), { capacity: 1 });
type Reader = Effect.Success<ReturnType<typeof connect>>;

/** Stops at the matching event without consuming the next one. */
const takeUntil = Effect.fnUntraced(function* (
  reader: Reader,
  predicate: (event: Event) => boolean = (event) => event.event === "ready",
) {
  const events: Event[] = [];
  while (true) {
    const event = yield* Queue.take(reader);
    events.push(event);
    if (predicate(event)) return events;
  }
});

const take = (reader: Reader, count: number) => Effect.replicateEffect(Queue.take(reader), count);

/** Decodes edits with the protocol schema. */
const decodeChanges = (...list: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(Schemas.EditRequest))({
    changes: list,
  }).changes;

/** Collects the catalog snapshot through the `ready` event. */
const catalogSnapshot = Effect.gen(function* () {
  const catalog = yield* Catalog.Client;
  return yield* catalog.Events({}).pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.runCollect,
  );
});

const projectId = Effect.map(catalogSnapshot, (events) => {
  const project = events.find((event) => event.event === "project");
  if (!project) throw new Error("The catalog has no project");
  return project.data.project.id;
});

/** Creates a notebook in the catalog's project. */
const create = Effect.fnUntraced(function* (notebook: Client, key: string) {
  return yield* notebook.Create({
    project: yield* projectId,
    name: "Untitled",
    key,
  });
});

const add = (id: NotebookId, cell: string, key: string) => ({
  id,
  changes: decodeChanges({ kind: "create_cell", cell: { id: cell, code: "x" } }),
  key,
});

const remove = (id: NotebookId, cell: string, key: string) => ({
  id,
  changes: decodeChanges({ kind: "delete_cell", id: cell, base_etag: "*" }),
  key,
});

/** Creates cells `a` and `b` together so both share document version 2. */
const seed = Effect.fnUntraced(function* (notebook: Client, suffix = "") {
  const { id } = yield* create(notebook, `create${suffix}`);
  yield* notebook.Edit({
    id,
    changes: decodeChanges(
      { kind: "create_cell", cell: { id: "a", code: "a = 1" } },
      { kind: "create_cell", cell: { id: "b", code: "b = 1" } },
    ),
    key: `seed${suffix}`,
  });
  return id;
});

it.layer(layerClients, {
  buildPerTest: true,
})((it) => {
  it.effect("create stores the notebook and an empty document", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;

      const created = yield* create(notebook, "k1");
      const { id } = created;

      Vitest.expect(created).toEqual({
        id: Vitest.expect.any(String),
        project_id: yield* projectId,
        name: "Untitled",
        path: null,
        modified_at: null,
        operations: ["notebook.update", "notebook.delete", "notebook.edit"],
      });
      const snapshot = yield* readInitialEvents(notebook, { id });
      Vitest.expect(lines(snapshot)).toMatchInlineSnapshot(`
        "notebook Untitled
        document v1 []
        ready"
      `);
      Vitest.expect(snapshot[0]).toEqual({
        event: "notebook",
        data: { notebook: created },
      });
    }),
  );

  it.effect("the catalog tracks notebook creation, renaming and deletion", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const catalog = yield* Catalog.Client;
      const reader = yield* Stream.toQueue(catalog.Events({ kinds: ["notebook"] }), {
        capacity: 1,
      });
      Vitest.expect((yield* Queue.take(reader)).event).toBe("ready");

      const created = yield* create(notebook, "k1");
      const { id } = created;
      const renamed = yield* notebook.Rename({
        id,
        name: "Plots",
        key: "k2",
      });
      // Edits change the document without publishing a catalog event.
      yield* notebook.Edit(add(id, "c", "k3"));
      yield* notebook.Delete({ id, key: "k4" });

      const catalogEvents = yield* Effect.replicateEffect(Queue.take(reader), 3);
      Vitest.expect(catalogEvents).toMatchObject([
        { event: "notebook", data: { notebook: created, request_id: "k1" } },
        { event: "notebook", data: { notebook: renamed, request_id: "k2" } },
        { event: "notebook.removed", data: { id, request_id: "k4" } },
      ]);
      Vitest.expect((yield* catalogSnapshot).some((event) => event.event === "notebook")).toBe(
        false,
      );
    }),
  );

  it.effect("an unknown project leaves the create key available", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const problem = yield* Effect.flip(
        notebook.Create({
          project: Schemas.ProjectId.make("nowhere"),
          name: "Untitled",
          key: "k1",
        }),
      );

      Vitest.expect(problem._tag).toBe("NotFoundProblem");
      yield* create(notebook, "k1");
    }),
  );

  it.effect("a failed catalog update rolls back the rename and publishes nothing", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const sql = yield* SqlClient.SqlClient;
      const { id } = yield* create(notebook, "k1");
      const reader = yield* connect(notebook, { id });
      yield* takeUntil(reader);
      const before = yield* cursor(notebook, id);

      yield* sql`CREATE TRIGGER reject_listing BEFORE UPDATE ON host_records
        WHEN NEW.stream = 'catalog' BEGIN SELECT RAISE(ABORT, 'catalog unavailable'); END`;
      const failed = yield* Effect.exit(notebook.Rename({ id, name: "Rejected", key: "k2" }));
      yield* sql`DROP TRIGGER reject_listing`;

      Vitest.assert(Exit.isFailure(failed));
      Vitest.expect(Cause.hasDies(failed.cause)).toBe(true);
      Vitest.expect(yield* since(notebook, id, before)).toBe("");
      yield* notebook.Rename({ id, name: "Plots", key: "k2" });
      Vitest.expect(lines(yield* take(reader, 1))).toBe("notebook Plots (k2)");
    }),
  );

  it.effect("renaming changes only the notebook and repeating the name writes nothing", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const created = yield* create(notebook, "k1");
      const { id } = created;
      const before = yield* cursor(notebook, id);
      const renamed = yield* notebook.Rename({ id, name: "Plots", key: "k2" });

      Vitest.expect(renamed).toEqual({ ...created, name: "Plots" });
      Vitest.expect(yield* since(notebook, id, before)).toBe("notebook Plots (k2)");
      const after = yield* cursor(notebook, id);
      yield* notebook.Rename({ id, name: "Plots", key: "k3" });
      Vitest.expect(yield* since(notebook, id, after)).toBe("");
    }),
  );

  it.effect("renaming a missing notebook fails with NotFoundProblem", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const problem = yield* Effect.flip(
        notebook.Rename({ id: missingId, name: "Plots", key: "k1" }),
      );
      Vitest.expect(problem._tag).toBe("NotFoundProblem");
    }),
  );

  it.effect("a delete removes the notebook and ends its readers' streams", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const reader = yield* connect(notebook, { id });
      const cells = yield* connect(notebook, { id, kinds: ["cell"] });
      yield* takeUntil(reader);
      yield* takeUntil(cells);

      yield* notebook.Delete({ id, key: "k2" });

      Vitest.expect(lines(yield* Queue.collect(reader))).toBe(`notebook.removed ${id} (k2)`);

      // A reader that did not select the notebook is sent nothing, and its
      // stream ends as well.
      Vitest.expect(yield* Queue.collect(cells)).toEqual([]);

      const stream = yield* Effect.flip(readInitialEvents(notebook, { id }));
      const edit = yield* Effect.flip(notebook.Edit(add(id, "c", "k3")));
      Vitest.expect([stream._tag, edit._tag]).toEqual(["NotFoundProblem", "NotFoundProblem"]);
    }),
  );

  it.effect("a reader racing a delete sees a complete snapshot or a missing notebook", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "create");
      const [opened, renamed] = yield* Effect.all(
        [
          Effect.result(readInitialEvents(notebook, { id })),
          Effect.result(notebook.Rename({ id, name: "Plots", key: "rename" })),
          notebook.Delete({ id, key: "delete" }),
        ],
        { concurrency: "unbounded" },
      );

      if (Result.isFailure(opened)) {
        Vitest.expect(opened.failure._tag).toBe("NotFoundProblem");
      } else {
        Vitest.expect(opened.success.map((event) => event.event).sort()).toEqual([
          "document",
          "notebook",
          "ready",
        ]);
      }
      if (Result.isFailure(renamed)) Vitest.expect(renamed.failure._tag).toBe("NotFoundProblem");
      Vitest.expect((yield* catalogSnapshot).some((event) => event.event === "notebook")).toBe(
        false,
      );
    }),
  );

  it.effect("retrying a successful delete succeeds after the notebook is gone", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k1");
      yield* notebook.Delete({ id, key: "k2" });

      yield* notebook.Delete({ id, key: "k2" });
      // Another request to delete it finds no notebook.
      const other = yield* Effect.flip(notebook.Delete({ id, key: "k3" }));
      Vitest.expect(other._tag).toBe("NotFoundProblem");
    }),
  );

  it.effect("an edit stores what it changed and answers with the document", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const before = yield* cursor(notebook, id);

      const reply = yield* notebook.Edit({
        id,
        changes: decodeChanges(
          {
            kind: "replace_cell",
            cell: { id: "a", code: "a = 2" },
            base_etag: "*",
          },
          { kind: "delete_cell", id: "b", base_etag: "*" },
          { kind: "create_cell", cell: { id: "c", code: "c = 3" } },
        ),
        key: "k2",
      });

      Vitest.expect(reply.document.version).toBe(3);
      Vitest.expect(reply.document.order).toEqual(["a", "c"]);
      Vitest.expect(reply.cells).toMatchObject({ a: { version: 3 }, b: null, c: { version: 3 } });
      Vitest.expect(yield* since(notebook, id, before)).toMatchInlineSnapshot(`
          "cell a v3 (k2)
          cell c v3 (k2)
          cell.removed b (k2)
          document v3 [a, c] (k2)"
        `);
    }),
  );

  it.effect("an edit that changes nothing writes nothing", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const before = yield* cursor(notebook, id);

      const reply = yield* notebook.Edit({
        id,
        changes: decodeChanges({
          kind: "replace_cell",
          cell: { id: "a", code: "a = 1" },
          base_etag: "*",
        }),
        key: "k2",
      });

      Vitest.expect(reply.document.version).toBe(2);
      Vitest.expect(reply.cells["a"]?.version).toBe(2);
      Vitest.expect(yield* since(notebook, id, before)).toBe("");
    }),
  );

  it.effect("a stale edit writes nothing, publishes nothing and frees its key", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const reader = yield* connect(notebook, { id });
      const before = (yield* takeUntil(reader)).at(-1)?.id ?? "";
      const problem = yield* Effect.flip(
        notebook.Edit({
          id,
          changes: decodeChanges(
            { kind: "create_cell", cell: { id: "c", code: "x" } },
            { kind: "delete_cell", id: "b", base_etag: "stale" },
          ),
          key: "k2",
        }),
      );
      Vitest.expect(problem._tag).toBe("PreconditionFailedProblem");
      Vitest.expect(yield* since(notebook, id, before)).toBe("");

      // Reuse the failed request's key. Only this edit reaches the reader.
      yield* notebook.Edit(add(id, "d", "k2"));
      Vitest.expect(lines(yield* take(reader, 2))).toMatchInlineSnapshot(`
          "cell d v3 (k2)
          document v3 [a, b, d] (k2)"
        `);
    }),
  );

  it.effect("a key used for a different request is a conflict", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k1");
      yield* notebook.Edit(add(id, "c", "k2"));
      const before = yield* cursor(notebook, id);

      // The same operation with other content, and another operation.
      const other = yield* Effect.flip(notebook.Edit(add(id, "d", "k2")));
      const edit = yield* Effect.flip(notebook.Edit(add(id, "d", "k1")));
      // Another notebook, since keys belong to the host.
      const { id: otherId } = yield* create(notebook, "k3");
      const otherBefore = yield* cursor(notebook, otherId);
      const elsewhere = yield* Effect.flip(notebook.Edit(add(otherId, "c", "k2")));

      Vitest.expect([other._tag, edit._tag, elsewhere._tag]).toEqual([
        "ConflictProblem",
        "ConflictProblem",
        "ConflictProblem",
      ]);
      Vitest.expect(yield* since(notebook, id, before)).toBe("");
      Vitest.expect(yield* since(notebook, otherId, otherBefore)).toBe("");
    }),
  );

  it.effect("the retry window expires after five minutes but replay retains the request ID", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k1");
      const before = yield* cursor(notebook, id);
      const edited = yield* notebook.Edit(add(id, "c", "k2"));

      yield* TestClock.adjust("299 seconds");
      Vitest.expect(yield* notebook.Edit(add(id, "c", "k2"))).toEqual(edited);

      yield* TestClock.adjust("1 second");
      const again = yield* Effect.flip(notebook.Edit(add(id, "c", "k2")));
      Vitest.expect(again._tag).toBe("PreconditionFailedProblem");
      Vitest.expect((yield* create(notebook, "k1")).id).not.toBe(id);
      Vitest.expect(yield* since(notebook, id, before)).toBe(
        "cell c v2 (k2)\ndocument v2 [c] (k2)",
      );
    }),
  );

  it.effect("a key must have between 1 and 256 characters", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      for (const key of ["", "k".repeat(257)]) {
        const problem = yield* Effect.flip(create(notebook, key));
        Vitest.expect(problem._tag).toBe("InvalidRequestProblem");
      }
      yield* create(notebook, "k".repeat(256));
    }),
  );

  it.effect("notebooks in one database keep their own cells", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const otherId = yield* seed(notebook, "-other");
      const before = yield* cursor(notebook, otherId);

      const reply = yield* notebook.Edit(remove(id, "a", "k3"));

      Vitest.expect(reply.document.order).toEqual(["b"]);
      Vitest.expect(yield* since(notebook, otherId, before)).toBe("");
      // The other notebook still has the cell, so it cannot create it again.
      const problem = yield* Effect.flip(notebook.Edit(add(otherId, "a", "k4")));
      Vitest.expect(problem._tag).toBe("PreconditionFailedProblem");
    }),
  );

  it.effect("edits made at once apply one after another", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k0");
      const cells = Array.from({ length: 12 }, (_, index) => `c${index}`);
      const reader = yield* connect(notebook, { id });
      yield* takeUntil(reader);

      const replies = yield* Effect.forEach(
        cells,
        (cell) => notebook.Edit(add(id, cell, `key-${cell}`)),
        { concurrency: "unbounded" },
      );

      // Each edit saw the one before it, so no version was produced twice.
      Vitest.expect(
        replies.map((reply) => reply.document.version).toSorted((a, b) => a - b),
      ).toEqual(cells.map((_, index) => index + 2));
      const last = replies.find((reply) => reply.document.version === 13);
      Vitest.expect(last?.document.order.toSorted()).toEqual(cells.toSorted());

      // Each cell and its document arrive together, in commit order.
      const events = yield* take(reader, cells.length * 2);
      Vitest.expect(events.map((event) => event.data.request_id)).toEqual(
        last?.document.order.flatMap((id) => [`key-${id}`, `key-${id}`]),
      );
    }),
  );

  it.effect("a reconnect replays only the winning edit to a cell", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "create");
      const initial = yield* notebook.Edit(add(id, "a", "seed"));
      const before = yield* cursor(notebook, id);
      const results = yield* Effect.forEach(
        ["x = 1", "x = 2"],
        (code) =>
          Effect.result(
            notebook.Edit({
              id,
              key: code,
              changes: decodeChanges({
                kind: "replace_cell",
                cell: { id: "a", code },
                base_etag: initial.cells["a"]?.etag,
              }),
            }),
          ),
        { concurrency: "unbounded" },
      );
      Vitest.expect(results.filter(Result.isFailure).map((r) => r.failure._tag)).toEqual([
        "PreconditionFailedProblem",
      ]);
      const [winner] = results.filter(Result.isSuccess);
      const events = yield* readInitialEvents(notebook, {
        id,
        cursor: before,
      });
      Vitest.expect(events).toMatchObject([
        { event: "cell" },
        { event: "document", data: { document: winner.success.document } },
        { event: "ready" },
      ]);
    }),
  );

  it.effect("readers that connect during edits see each edit once", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k1");
      const cells = Array.from({ length: 60 }, (_, index) => `c${index}`);

      const edits = yield* Effect.forkChild(
        Effect.forEach(cells, (cell) => notebook.Edit(add(id, cell, `k-${cell}`)), {
          concurrency: 4,
        }),
      );
      // The readers connect one after another while the edits are applied.
      const readers = yield* Effect.forEach(
        Array.from({ length: 12 }),
        Effect.fnUntraced(function* () {
          const reader = yield* connect(notebook, { id });
          return { reader, opened: yield* takeUntil(reader) };
        }),
      );
      yield* Fiber.join(edits);
      yield* notebook.Edit(add(id, "last", "k2"));

      const initialVersions: Array<number> = [];
      for (const { reader, opened } of readers) {
        const live = yield* takeUntil(
          reader,
          (event) => event.event === "document" && event.data.document.version === 62,
        );
        // The versions of the document arrive in order, each one once.
        const versions = [...opened, ...live].flatMap((event) =>
          event.event === "document" ? [event.data.document.version] : [],
        );
        const first = versions[0] ?? 0;
        Vitest.expect(versions).toEqual(
          Array.from({ length: 63 - first }, (_, index) => first + index),
        );
        initialVersions.push(first);
      }
      // Verify that at least one reader joined while edits were in progress.
      Vitest.expect(initialVersions.some((version) => version > 1 && version < 61)).toBe(true);
    }),
  );

  it.effect("a reader that returns with its cursor is sent what it missed", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const before = yield* cursor(notebook, id);
      yield* notebook.Edit(add(id, "c", "k2"));

      const reader = yield* connect(notebook, { id, cursor: before });
      const missed = yield* takeUntil(reader);
      yield* notebook.Edit(add(id, "d", "k3"));
      const live = yield* take(reader, 2);

      Vitest.expect(lines(missed)).toMatchInlineSnapshot(`
          "cell c v3 (k2)
          document v3 [a, b, c] (k2)
          ready"
        `);
      Vitest.expect(lines(live)).toMatchInlineSnapshot(`
          "cell d v4 (k3)
          document v4 [a, b, c, d] (k3)"
        `);
      // The cursor of `ready` covers what the reader was sent before it, so
      // returning with it gets only the later edit.
      const ready = missed.at(-1)?.id ?? "";
      Vitest.expect(yield* since(notebook, id, ready)).toBe(lines(live));
    }),
  );

  it.effect("a cursor that cannot be answered gets a reset and a snapshot", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);

      const events = yield* readInitialEvents(notebook, {
        id,
        cursor: "nonsense",
      });

      Vitest.expect(lines(events)).toMatchInlineSnapshot(`
          "reset
          notebook Untitled
          cell a v2
          cell b v2
          document v2 [a, b]
          ready"
        `);
    }),
  );

  it.effect("a reader is sent only the kinds it selects", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);

      // A kind that only the catalog stream carries selects nothing here.
      const reader = yield* connect(notebook, {
        id,
        kinds: ["cell", "project"],
      });
      const opened = yield* takeUntil(reader);
      yield* notebook.Edit(add(id, "c", "k2"));
      yield* notebook.Edit(remove(id, "c", "k3"));

      Vitest.expect(lines(opened)).toMatchInlineSnapshot(`
        "cell a v2
        cell b v2
        ready"
      `);
      // A kind selects its removals too, and the document is left out.
      Vitest.expect(lines(yield* take(reader, 2))).toMatchInlineSnapshot(`
        "cell c v3 (k2)
        cell.removed c (k3)"
      `);
    }),
  );

  it.effect("a run filter excludes records that belong to no run", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);

      const events = yield* readInitialEvents(notebook, {
        id,
        run: Schemas.RunId.make("r1"),
      });

      // The notebook, its cells and its document belong to no run.
      Vitest.expect(lines(events)).toMatchInlineSnapshot(`"ready"`);
    }),
  );

  it.effect("readers of other notebooks are sent nothing", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = yield* seed(notebook);
      const otherId = yield* seed(notebook, "-other");
      const first = yield* connect(notebook, { id });
      const second = yield* connect(notebook, { id });
      const other = yield* connect(notebook, { id: otherId });
      yield* Effect.forEach([first, second, other], (reader) => takeUntil(reader));

      yield* notebook.Edit(add(id, "c", "k3"));
      yield* notebook.Edit(add(otherId, "d", "k4"));

      // Both readers of the first notebook are sent its edit.
      const sent = lines(yield* take(first, 2));
      Vitest.expect(sent).toMatchInlineSnapshot(`
        "cell c v3 (k3)
        document v3 [a, b, c] (k3)"
      `);
      Vitest.expect(lines(yield* take(second, 2))).toBe(sent);
      // The next events of the other notebook's reader are its own edit.
      Vitest.expect(lines(yield* take(other, 2))).toMatchInlineSnapshot(`
        "cell d v3 (k4)
        document v3 [a, b, d] (k4)"
      `);
    }),
  );

  it.effect("opening a stream rejects missing notebooks and empty cursors", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const missing = yield* Effect.flip(readInitialEvents(notebook, { id: missingId }));
      Vitest.expect(missing._tag).toBe("NotFoundProblem");

      const { id } = yield* create(notebook, "k1");
      const empty = yield* Effect.flip(readInitialEvents(notebook, { id, cursor: "" }));
      Vitest.expect(empty._tag).toBe("InvalidRequestProblem");
    }),
  );

  it.effect("a reader that falls behind is cut off", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k1");
      const reader = yield* connect(notebook, { id, kinds: ["cell"] });
      yield* takeUntil(reader);
      const notebookReader = yield* connect(notebook, { id, kinds: ["notebook"] });
      yield* takeUntil(notebookReader);

      // 1024 events may wait for a reader. These edits add 1536
      // cells, 128 at a time, and the reader takes none.
      const cells = Array.from({ length: 1536 }, (_, at) => `c${at}`);
      for (let start = 0; start < cells.length; start += 128) {
        yield* notebook.Edit({
          id,
          changes: decodeChanges(
            ...cells
              .slice(start, start + 128)
              .map((id) => ({ kind: "create_cell", cell: { id, code: "x" } })),
          ),
          key: `add-${start}`,
        });
      }

      const sent = yield* Queue.collect(reader);
      Vitest.expect(sent.length).toBeGreaterThanOrEqual(1024);
      Vitest.expect(sent.length).toBeLessThan(cells.length);

      // Unrelated writes must not fill the other reader's buffer.
      yield* notebook.Rename({ id, name: "Plots", key: "rename" });
      Vitest.expect(lines(yield* take(notebookReader, 1))).toBe("notebook Plots (rename)");

      // Without a cursor, a fresh snapshot could hide dropped events.
      const cursor = sent.at(-1)?.id;
      Vitest.assert.isDefined(cursor);
      const resumed = yield* readInitialEvents(notebook, {
        id,
        kinds: ["cell"],
        cursor,
      });
      Vitest.expect(
        [...sent, ...resumed].map((event) =>
          event.event === "cell" ? event.data.cell.id : event.event,
        ),
      ).toEqual([...cells, "ready"]);
    }),
  );

  it.effect("a request sent twice at once is performed once", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const { id } = yield* create(notebook, "k1");

      // Performed twice, the second would find that the cell exists.
      const replies = yield* Effect.all(
        [
          notebook.Edit(add(id, "c", "k2")),
          notebook.Edit({
            key: "k2",
            changes: decodeChanges({ cell: { code: "x", id: "c" }, kind: "create_cell" }),
            id,
          }),
        ],
        { concurrency: 2 },
      );

      Vitest.expect(replies[1]).toEqual(replies[0]);
      Vitest.expect(replies[0].document.order).toEqual(["c"]);
    }),
  );
});

it.layer(layerDatabase, { buildPerTest: true })((it) => {
  it.effect("reloading the handlers preserves edits, cursors and retry replies", () =>
    Effect.gen(function* () {
      /** Runs `use` against notebooks loaded from the test's database. */
      const withNotebookClient = <A, E>(
        use: (notebook: Client) => Effect.Effect<A, E, Catalog.Client>,
      ) =>
        Effect.flatMap(Notebook.Client, use).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(Catalog.layer, Notebook.layer)),
        );

      const first = yield* withNotebookClient((notebook) =>
        Effect.gen(function* () {
          const { id } = yield* create(notebook, "k1");
          const edited = yield* notebook.Edit(add(id, "a", "k2"));
          // A retry must return the original reply even after another edit.
          yield* notebook.Edit(add(id, "b", "k3"));
          return { id, edited, cursor: yield* cursor(notebook, id) };
        }),
      );

      // Rebuild both services on the same database.
      const second = yield* withNotebookClient((notebook) =>
        Effect.gen(function* () {
          const { id } = yield* create(notebook, "k1");
          return {
            id,
            retried: yield* notebook.Edit(add(id, "a", "k2")),
            listed: (yield* catalogSnapshot).find((event) => event.event === "notebook")?.data
              .notebook.id,
            next: yield* notebook.Edit(add(id, "c", "k4")),
            missed: yield* since(notebook, id, first.cursor),
          };
        }),
      );

      Vitest.expect(second.id).toBe(first.id);
      Vitest.expect(second.retried).toEqual(first.edited);
      Vitest.expect(second.listed).toBe(first.id);
      Vitest.expect(second.next.document.order).toEqual(["a", "b", "c"]);
      Vitest.expect(second.missed).toMatchInlineSnapshot(`
        "cell c v4 (k4)
        document v4 [a, b, c] (k4)"
      `);
    }),
  );
});
