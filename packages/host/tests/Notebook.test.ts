import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import type * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Context, Effect, Exit, Fiber, Latch, Layer, Queue, Result, Schema, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import * as Vitest from "vite-plus/test";

import * as Catalog from "../src/Catalog.ts";
import * as Host from "../src/index.ts";
import * as Notebook from "../src/Notebook.ts";

const it = EffectVitest.makeMethods(Vitest.it);

/** An in-memory database and the other services the handlers need. */
const layerDatabase = Layer.mergeAll(
  Host.Runtimes.layerUnavailable,
  SqliteClient.layer({ filename: ":memory:" }),
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
);

type Client = typeof Notebook.Client.Service;

type NotebookId = typeof Schemas.NotebookId.Type;
const missingId = Schemas.NotebookId.make("missing");

type Event = Protocol.Notebook.StreamEvent;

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
    id: yield* Notebook.idOf(key),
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
  const id = (yield* create(notebook, `create${suffix}`)).id;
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

it.layer(Host.layer.pipe(Layer.provideMerge(layerDatabase)), {
  buildPerTest: true,
})((it) => {
  const workspace = Schemas.Project.make({
    id: Schemas.ProjectId.make("workspace"),
    name: "Workspace",
    root: null,
    status: "indexed",
    message: null,
    operations: [],
  });
  const report = Schemas.Notebook.make({
    id: Schemas.NotebookId.make("report"),
    project_id: workspace.id,
    name: "Report",
    path: null,
    operations: ["notebook.edit"],
    modified_at: null,
  });

  it.effect("a host without compute reports a failed start on the notebook stream", () =>
    Effect.gen(function* () {
      const client = yield* Notebook.Client;
      const notebook = yield* create(client, "create");
      const reader = yield* connect(client, { id: notebook.id, kinds: ["runtime"] });
      yield* takeUntil(reader);

      const start = yield* client.Start({ id: notebook.id, key: "start" });
      const starting = yield* Queue.take(reader);
      const ended = yield* Queue.take(reader);

      EffectVitest.assert.containsSubset(starting.data, { runtime: start.runtime });
      const outcome = {
        kind: "failed",
        message: "This host does not have a compute backend configured.",
      };
      EffectVitest.assert.containsSubset(ended.data, {
        request_id: "start",
        runtime: { id: start.runtime.id, state: { status: "ended", outcome } },
      });
    }),
  );

  it.effect("the application can list notebooks in a project that forbids client creation", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const notebook = yield* Notebook.Client;
      const missingProject = yield* Effect.flip(host.registerNotebook(report));
      EffectVitest.assert.strictEqual(missingProject._tag, "NotFoundProblem");

      yield* host.registerProject(workspace);
      const id = yield* Notebook.idOf("report");
      const denied = yield* Effect.flip(
        notebook.Create({
          project: workspace.id,
          id,
          name: report.name,
          key: "report",
        }),
      );
      EffectVitest.assert.strictEqual(denied._tag, "ForbiddenProblem");

      yield* host.registerNotebook(report);
      const start = yield* Effect.flip(notebook.Start({ id: report.id, key: "start" }));
      EffectVitest.assert.strictEqual(start._tag, "ForbiddenProblem");

      const catalog = yield* Catalog.Client;
      const listed = yield* catalog.Notebook({ id: report.id });
      EffectVitest.assert.deepStrictEqual(listed, report);
    }),
  );

  it.effect("a listed notebook cannot change projects before its first load", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const otherProject = yield* projectId;
      yield* host.registerProject(workspace);
      yield* host.registerNotebook(report);

      const moved = yield* Effect.flip(
        host.registerNotebook({ ...report, project_id: otherProject }),
      );
      Vitest.expect(moved._tag).toBe("ConflictProblem");
    }),
  );

  it.effect("a withdrawn project keeps its loaded notebooks and their edits", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const catalog = yield* Catalog.Client;
      const notebook = yield* Notebook.Client;
      const id = report.id;
      const otherProject = yield* projectId;
      yield* host.registerProject(workspace);
      yield* host.registerNotebook(report);
      yield* notebook.Edit(add(id, "a", "edit"));
      const snapshot = yield* readInitialEvents(notebook, { id });

      yield* host.unregisterProject(workspace.id);
      const missingProject = yield* Effect.flip(catalog.Project({ id: workspace.id }));
      const missingNotebook = yield* Effect.flip(catalog.Notebook({ id }));
      Vitest.expect(missingProject._tag).toBe("NotFoundProblem");
      Vitest.expect(missingNotebook._tag).toBe("NotFoundProblem");

      // The stored notebook still owns its ID while the listing is absent.
      const moved = yield* Effect.flip(
        host.registerNotebook({ ...report, project_id: otherProject }),
      );
      Vitest.expect(moved._tag).toBe("ConflictProblem");

      yield* host.registerProject(workspace);
      yield* host.registerNotebook(report);
      Vitest.expect(yield* readInitialEvents(notebook, { id })).toEqual(snapshot);
    }),
  );

  it.effect("create stores the notebook and an empty document", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;

      const created = yield* create(notebook, "k1");
      const id = created.id;

      Vitest.expect(created).toEqual({
        id: "nb_dat0gea6y6rcz2ww",
        project_id: yield* projectId,
        name: "Untitled",
        path: null,
        modified_at: null,
        operations: [
          "notebook.update",
          "notebook.delete",
          "notebook.edit",
          "notebook.save",
          "runtime.start",
          "runtime.stop",
          "runtime.restart",
          "runtime.run",
          "runtime.execute",
          "runtime.cancel",
          "runtime.interrupt",
          "input.reply",
        ],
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

  it.effect("save marks the current revision until the next save", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = (yield* create(notebook, "create")).id;
      const edited = yield* notebook.Edit(add(id, "a", "edit"));
      Vitest.expect(edited.document.saved_etag).toBeNull();
      const saved = yield* notebook.Save({ id, key: "save" });
      Vitest.expect(saved.document).toEqual({
        ...edited.document,
        saved_etag: edited.document.etag,
      });
      const next = yield* notebook.Edit(add(id, "b", "next"));
      Vitest.expect(next.document.saved_etag).toBe(edited.document.etag);
      Vitest.expect(next.document.etag).not.toBe(edited.document.etag);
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
      const id = created.id;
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

  it.effect("live readers receive one event for a changed registration", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const notebook = yield* Notebook.Client;
      const created = yield* create(notebook, "create");
      const id = created.id;
      const reader = yield* connect(notebook, { id });
      yield* takeUntil(reader);
      const updated = { ...created, name: "Report" };
      yield* host.registerNotebook(updated);
      const after = yield* cursor(notebook, id);
      yield* host.registerNotebook(updated);
      Vitest.expect(yield* cursor(notebook, id)).toBe(after);
      yield* notebook.Edit(add(id, "a", "edit"));
      Vitest.expect(lines(yield* take(reader, 2))).toBe("notebook Report\ncell a v2 (edit)");
    }),
  );

  it.effect("a failed metadata update rolls back the catalog listing", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const catalog = yield* Catalog.Client;
      const notebook = yield* Notebook.Client;
      const sql = yield* SqlClient.SqlClient;
      const created = yield* create(notebook, "create");
      const id = created.id;
      const before = yield* cursor(notebook, id);
      yield* sql`
        CREATE TRIGGER reject_metadata
        BEFORE UPDATE ON host_records
        WHEN NEW.stream != 'catalog'
        BEGIN
          SELECT RAISE(ABORT, 'write failed');
        END
      `;
      const result = yield* Effect.exit(host.registerNotebook({ ...created, operations: [] }));
      Vitest.expect(Exit.hasDies(result)).toBe(true);
      Vitest.expect(yield* catalog.Notebook({ id })).toEqual(created);
      Vitest.expect(yield* cursor(notebook, id)).toBe(before);
    }),
  );

  it.effect("a withdrawn notebook keeps its edits and a rename cannot relist it", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const catalog = yield* Catalog.Client;
      const notebook = yield* Notebook.Client;
      const created = yield* create(notebook, "create");
      const id = created.id;
      yield* host.unregisterNotebook(id);
      yield* notebook.Edit(add(id, "a", "edit"));
      const rename = yield* Effect.flip(notebook.Rename({ id, key: "rename", name: "New" }));
      Vitest.expect(rename._tag).toBe("NotFoundProblem");
      Vitest.expect((yield* Effect.flip(catalog.Notebook({ id })))._tag).toBe("NotFoundProblem");
      yield* host.registerNotebook(created);
      Vitest.expect(lines(yield* readInitialEvents(notebook, { id }))).toContain("cell a");
    }),
  );

  it.effect("an unknown project leaves the create key available", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const problem = yield* Effect.flip(
        notebook.Create({
          id: yield* Notebook.idOf("k1"),
          project: Schemas.ProjectId.make("nowhere"),
          name: "Untitled",
          key: "k1",
        }),
      );

      Vitest.expect(problem._tag).toBe("NotFoundProblem");
      yield* create(notebook, "k1");
    }),
  );

  it.effect("a failed catalog update leaves the committed rename visible to notebook readers", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const sql = yield* SqlClient.SqlClient;
      const created = yield* create(notebook, "k1");
      const id = created.id;
      const before = yield* cursor(notebook, id);

      yield* sql`
        CREATE TRIGGER reject_listing
        BEFORE UPDATE ON host_records
        WHEN NEW.stream = 'catalog'
        BEGIN
          SELECT RAISE(ABORT, 'catalog unavailable');
        END
      `;
      yield* notebook.Rename({ id, name: "Plots", key: "k2" });
      yield* sql`DROP TRIGGER reject_listing`;

      Vitest.expect(yield* since(notebook, id, before)).toBe("notebook Plots (k2)");
      Vitest.expect(yield* catalogSnapshot).toContainEqual({
        event: "notebook",
        data: { notebook: created },
      });
      const renamed = yield* notebook.Rename({ id, name: "Figures", key: "k3" });
      Vitest.expect(yield* catalogSnapshot).toContainEqual({
        event: "notebook",
        data: { notebook: renamed },
      });
    }),
  );

  it.effect("renaming changes only the notebook and repeating the name writes nothing", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const created = yield* create(notebook, "k1");
      const id = created.id;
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
      const id = (yield* create(notebook, "create")).id;
      const result = yield* Effect.all(
        {
          opened: Effect.result(readInitialEvents(notebook, { id })),
          renamed: Effect.result(notebook.Rename({ id, name: "Plots", key: "rename" })),
          deleted: notebook.Delete({ id, key: "delete" }),
        },
        { concurrency: "unbounded" },
      );

      if (Result.isFailure(result.opened)) {
        Vitest.expect(result.opened.failure._tag).toBe("NotFoundProblem");
      } else {
        Vitest.expect(result.opened.success.map((event) => event.event).sort()).toEqual([
          "document",
          "notebook",
          "ready",
        ]);
      }
      if (Result.isFailure(result.renamed))
        Vitest.expect(result.renamed.failure._tag).toBe("NotFoundProblem");
      Vitest.expect((yield* catalogSnapshot).some((event) => event.event === "notebook")).toBe(
        false,
      );
    }),
  );

  it.effect("retrying a successful delete succeeds after the notebook is gone", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = (yield* create(notebook, "k1")).id;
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
      const id = (yield* create(notebook, "k1")).id;
      yield* notebook.Edit(add(id, "c", "k2"));
      const before = yield* cursor(notebook, id);

      // The same operation with other content, and another operation.
      const other = yield* Effect.flip(notebook.Edit(add(id, "d", "k2")));
      const edit = yield* Effect.flip(notebook.Edit(add(id, "d", "k1")));
      // Another notebook, since keys belong to the host.
      const otherId = (yield* create(notebook, "k3")).id;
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
      const id = (yield* create(notebook, "k1")).id;
      const before = yield* cursor(notebook, id);
      const edited = yield* notebook.Edit(add(id, "c", "k2"));

      yield* TestClock.adjust("299 seconds");
      Vitest.expect(yield* notebook.Edit(add(id, "c", "k2"))).toEqual(edited);

      yield* TestClock.adjust("1 second");
      const again = yield* Effect.flip(notebook.Edit(add(id, "c", "k2")));
      Vitest.expect(again._tag).toBe("PreconditionFailedProblem");
      const duplicate = yield* Effect.flip(create(notebook, "k1"));
      Vitest.expect(duplicate._tag).toBe("ConflictProblem");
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
      const id = (yield* create(notebook, "k0")).id;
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
      const id = (yield* create(notebook, "create")).id;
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
      const winner = results.filter(Result.isSuccess)[0];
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
      const id = (yield* create(notebook, "k1")).id;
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
      for (const connection of readers) {
        const live = yield* takeUntil(
          connection.reader,
          (event) => event.event === "document" && event.data.document.version === 62,
        );
        // The versions of the document arrive in order, each one once.
        const versions = [...connection.opened, ...live].flatMap((event) =>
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

      const id = (yield* create(notebook, "k1")).id;
      const empty = yield* Effect.flip(readInitialEvents(notebook, { id, cursor: "" }));
      Vitest.expect(empty._tag).toBe("InvalidRequestProblem");
    }),
  );

  it.effect("a reader that falls behind is cut off", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = (yield* create(notebook, "k1")).id;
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
      const id = (yield* create(notebook, "k1")).id;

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
  it.effect.each(["notebook", "project"])("a rename cannot undo %s withdrawal", (target) =>
    Effect.gen(function* () {
      const catalogWriter = yield* Host.Service;
      const catalog = yield* Catalog.Client;
      // Pause the real catalog write after SQLite commits the rename.
      const renameCommitted = yield* Latch.make();
      const allowPublication = yield* Latch.make();
      const services = yield* Layer.build(Notebook.layer).pipe(
        Effect.provideService(Host.Service, {
          ...catalogWriter,
          registerNotebook: (record, requestId) =>
            Effect.gen(function* () {
              if (requestId === "rename") {
                yield* renameCommitted.open;
                yield* allowPublication.await;
              }
              yield* catalogWriter.registerNotebook(record, requestId);
            }),
        }),
      );
      const notebook = Context.get(services, Notebook.Client);
      const host = Context.get(services, Host.Service);
      const created = yield* create(notebook, "create");
      const id = created.id;
      const project = yield* catalog.Project({ id: created.project_id });
      const rename = yield* Effect.forkChild(notebook.Rename({ id, name: "Plots", key: "rename" }));
      yield* renameCommitted.await;

      // Re-listing just the project must not bring back its notebooks.
      const withdraw =
        target === "notebook"
          ? host.unregisterNotebook(id)
          : Effect.andThen(host.unregisterProject(project.id), host.registerProject(project));
      const withdrawal = yield* Effect.forkChild(withdraw, { startImmediately: true });

      yield* allowPublication.open;
      yield* Fiber.join(rename);
      yield* Fiber.join(withdrawal);
      Vitest.expect(yield* catalog.Project({ id: project.id })).toEqual(project);
      Vitest.expect((yield* Effect.flip(catalog.Notebook({ id })))._tag).toBe("NotFoundProblem");
    }).pipe(Effect.provide(Catalog.layer)),
  );

  it.effect("a failed receipt rolls back the rename when the catalog has its own database", () =>
    Effect.gen(function* () {
      // The caller keeps the catalog's SQL client in scope.
      const services = yield* Layer.build(
        Notebook.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
      );
      const notebook = Context.get(services, Notebook.Client);
      const sql = Context.get(services, SqlClient.SqlClient);
      const catalog = yield* Catalog.Client;
      const created = yield* create(notebook, "create");
      const id = created.id;
      const before = yield* cursor(notebook, id);

      yield* sql`
        CREATE TRIGGER reject_receipt
        BEFORE INSERT ON host_receipts
        BEGIN
          SELECT RAISE(ABORT, 'receipt unavailable');
        END
      `;
      const result = yield* Effect.exit(notebook.Rename({ id, name: "Plots", key: "rename" }));

      Vitest.expect(Exit.hasDies(result)).toBe(true);
      Vitest.expect(yield* since(notebook, id, before)).toBe("");
      Vitest.expect(yield* catalog.Notebook({ id })).toEqual(created);
    }).pipe(Effect.provide(Catalog.layer)),
  );

  // Only the external store is mocked. An unexpected load or save fails the test.
  const provideHost = (storage: Partial<typeof Host.Storage.Service> = {}) =>
    Effect.provide(Host.layer.pipe(Layer.provide(Layer.mock(Host.Storage, storage))));

  it.effect("re-registration changes permissions and the save path without reloading edits", () => {
    const loadNotebook = Vitest.vi.fn(() => Effect.succeed({ cells: [], saved: true }));
    const saveNotebook = Vitest.vi.fn<typeof Host.Storage.Service.saveNotebook>(() => Effect.void);
    return Effect.gen(function* () {
      const host = yield* Host.Service;
      const notebook = yield* Notebook.Client;
      const id = yield* Notebook.idOf("reports");
      const listing = {
        id,
        project_id: yield* projectId,
        name: "Report",
        path: "original.py",
        operations: ["notebook.edit", "notebook.save"],
        modified_at: null,
      };
      yield* host.registerNotebook(listing);
      const edited = yield* notebook.Edit(add(id, "a", "edit"));
      const before = yield* cursor(notebook, id);

      // The application moves the file and temporarily revokes both permissions.
      const moved = { ...listing, path: "moved.py", operations: [] };
      yield* host.registerNotebook(moved);
      const deniedSave = yield* Effect.flip(notebook.Save({ id, key: "save" }));
      Vitest.expect(deniedSave._tag).toBe("ForbiddenProblem");
      Vitest.expect(saveNotebook).not.toHaveBeenCalled();
      const deniedEdit = yield* Effect.flip(notebook.Edit(add(id, "b", "another-edit")));
      Vitest.expect(deniedEdit._tag).toBe("ForbiddenProblem");
      Vitest.expect(yield* readInitialEvents(notebook, { id, cursor: before })).toMatchObject([
        { event: "notebook", data: { notebook: moved } },
        { event: "ready" },
      ]);

      // Saving is allowed again. It must use the new path and the original edit.
      const writable = { ...moved, operations: ["notebook.save"] };
      yield* host.registerNotebook(writable);
      const result = yield* notebook.Save({ id, key: "save" });
      Vitest.expect(result.document.saved_etag).toBe(edited.document.etag);
      Vitest.expect(saveNotebook).toHaveBeenCalledExactlyOnceWith(
        writable,
        Vitest.expect.any(Array),
        { key: "save", decisions: undefined },
      );
      Vitest.expect(loadNotebook).toHaveBeenCalledTimes(1);
    }).pipe(provideHost({ loadNotebook, saveNotebook }));
  });

  it.effect("concurrent readers load a listed notebook once and save its retained results", () => {
    const cell = Schemas.CellId.make("a");
    const execution = Schemas.ExecutionId.make("ex");
    const contents = {
      saved: true,
      cells: [{ id: cell, code: "42" }],
      appConfig: { width: "full" },
      executions: [
        {
          id: execution,
          cell_id: cell,
          code_fingerprint: Schemas.CodeFingerprint.make("saved"),
          run_id: null,
          runtime_id: null,
          caused_by_id: null,
          created_at: null,
          state: {
            status: "completed",
            started_at: null,
            completed_at: null,
            outcome: { kind: "succeeded" },
            depends_on: {},
          },
        },
      ],
      outputs: [
        {
          id: Schemas.ItemId.make("out"),
          execution_id: execution,
          media: { mimetype: "text/plain", data: "42" },
        },
      ],
    } satisfies Host.Contents;
    const loadNotebook = Vitest.vi.fn(() => Effect.succeed(contents));
    const saveNotebook = Vitest.vi.fn<typeof Host.Storage.Service.saveNotebook>(() => Effect.void);
    return Effect.gen(function* () {
      const id = yield* Notebook.idOf("analysis");
      const host = yield* Host.Service;
      const notebook = yield* Notebook.Client;
      const listing = {
        id,
        project_id: yield* projectId,
        name: "Analysis",
        path: "analysis.py",
        operations: ["notebook.edit", "notebook.save"],
        modified_at: null,
      } satisfies typeof Schemas.Notebook.Type;
      yield* host.registerNotebook(listing);
      const duplicate = yield* Effect.flip(create(notebook, "analysis"));
      Vitest.expect(duplicate._tag).toBe("ConflictProblem");
      Vitest.expect(loadNotebook).not.toHaveBeenCalled();

      const read = readInitialEvents(notebook, { id });
      const snapshots = yield* Effect.all({ first: read, second: read }, { concurrency: 2 });
      Vitest.expect(loadNotebook).toHaveBeenCalledExactlyOnceWith(listing);
      Vitest.expect(snapshots.second).toEqual(snapshots.first);
      Vitest.expect(snapshots.first).toContainEqual({
        event: "output",
        data: { output: contents.outputs[0] },
      });
      const initial = snapshots.first.find((event) => event.event === "document")?.data.document;
      Vitest.assert.isDefined(initial);
      Vitest.expect(initial.app_config).toEqual(contents.appConfig);

      const edited = yield* notebook.Edit(add(id, "b", "edit"));
      Vitest.expect(edited.document.saved_etag).toBe(initial.etag);
      const snapshot = yield* readInitialEvents(notebook, { id });
      const before = snapshot.at(-1)?.id;
      Vitest.assert.isDefined(before);

      const request = { id, expectedEtag: edited.document.etag, key: "save" };
      const result = yield* notebook.Save(request);
      Vitest.expect(result).toEqual({
        document: { ...edited.document, saved_etag: edited.document.etag },
        cells: {},
      });
      Vitest.expect(yield* since(notebook, id, before)).toBe("document v2 [a, b] (save)");
      Vitest.expect(yield* notebook.Save(request)).toEqual(result);
      Vitest.expect(saveNotebook).toHaveBeenCalledExactlyOnceWith(listing, snapshot, {
        key: "save",
        decisions: undefined,
      });
    }).pipe(provideHost({ loadNotebook, saveNotebook }));
  });

  it.effect("an edit can retry a failed first read and extend an unsaved draft", () => {
    const loadNotebook = Vitest.vi
      .fn<typeof Host.Storage.Service.loadNotebook>(() =>
        Effect.succeed({ saved: false, cells: [{ id: Schemas.CellId.make("a"), code: "42" }] }),
      )
      .mockReturnValueOnce(Effect.fail(new Problems.InternalProblem({ detail: "Read failed" })));
    return Effect.gen(function* () {
      const host = yield* Host.Service;
      const notebook = yield* Notebook.Client;
      const id = yield* Notebook.idOf("draft");
      yield* host.registerNotebook({
        id,
        project_id: yield* projectId,
        name: "Draft",
        path: null,
        operations: ["notebook.edit"],
        modified_at: null,
      });

      const request = add(id, "b", "edit");
      Vitest.expect((yield* Effect.flip(notebook.Edit(request)))._tag).toBe("InternalProblem");
      const edited = yield* notebook.Edit(request);
      Vitest.expect(edited.document.order).toEqual(["a", "b"]);
      Vitest.expect(edited.document.saved_etag).toBeNull();
    }).pipe(provideHost({ loadNotebook }));
  });

  it.effect("deleting an unopened notebook never reads or writes external storage", () =>
    Effect.gen(function* () {
      const host = yield* Host.Service;
      const catalog = yield* Catalog.Client;
      const notebook = yield* Notebook.Client;
      const id = yield* Notebook.idOf("unopened");
      yield* host.registerNotebook({
        id,
        project_id: yield* projectId,
        name: "Unopened",
        path: "unopened.py",
        operations: ["notebook.delete"],
        modified_at: null,
      });

      const forbidden = yield* Effect.flip(notebook.Edit(add(id, "a", "edit")));
      Vitest.expect(forbidden._tag).toBe("ForbiddenProblem");
      yield* notebook.Delete({ id, key: "delete" });
      Vitest.expect((yield* Effect.flip(catalog.Notebook({ id })))._tag).toBe("NotFoundProblem");
      Vitest.expect((yield* Effect.flip(readInitialEvents(notebook, { id })))._tag).toBe(
        "NotFoundProblem",
      );
    }).pipe(provideHost()),
  );

  it.effect("a deleted notebook ID stays reserved after the retry window", () =>
    Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const host = yield* Host.Service;
      const catalog = yield* Catalog.Client;
      const created = yield* create(notebook, "create");
      const id = created.id;
      yield* notebook.Delete({ id, key: "delete" });
      yield* TestClock.adjust("5 minutes");
      const duplicate = yield* Effect.flip(create(notebook, "create"));
      Vitest.expect(duplicate._tag).toBe("ConflictProblem");
      const registration = yield* Effect.result(host.registerNotebook(created));
      Vitest.expect(registration).toMatchObject({ failure: { _tag: "ConflictProblem" } });
      Vitest.expect((yield* Effect.flip(catalog.Notebook({ id })))._tag).toBe("NotFoundProblem");
      const problem = yield* Effect.flip(readInitialEvents(notebook, { id }));
      Vitest.expect(problem._tag).toBe("NotFoundProblem");
    }).pipe(provideHost()),
  );

  it.effect("a failed save leaves the revision unsaved and its key available for retry", () => {
    const saveNotebook = Vitest.vi
      .fn<typeof Host.Storage.Service.saveNotebook>(() => Effect.void)
      .mockReturnValueOnce(Effect.fail(new Problems.InternalProblem({ detail: "Disk full" })));
    return Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = (yield* create(notebook, "create")).id;
      const edited = yield* notebook.Edit(add(id, "a", "edit"));
      const before = yield* cursor(notebook, id);
      const stale = yield* Effect.flip(
        notebook.Save({ id, key: "stale", expectedEtag: Schemas.Etag.make("old") }),
      );
      Vitest.expect(stale).toMatchObject({
        _tag: "PreconditionFailedProblem",
        document: edited.document,
      });

      const request = { id, key: "retry" };
      Vitest.expect((yield* Effect.flip(notebook.Save(request)))._tag).toBe("InternalProblem");
      Vitest.expect(yield* since(notebook, id, before)).toBe("");
      Vitest.expect((yield* notebook.Save(request)).document.saved_etag).toBe(edited.document.etag);
      Vitest.expect(saveNotebook).toHaveBeenCalledTimes(2);
    }).pipe(provideHost({ saveNotebook }));
  });

  it.effect("the retry window starts when a slow save finishes", () => {
    const saveNotebook = Vitest.vi.fn(() => TestClock.adjust("6 minutes"));
    return Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = (yield* create(notebook, "create")).id;
      const request = { id, key: "save" };
      const saved = yield* notebook.Save(request);
      Vitest.expect(yield* notebook.Save(request)).toEqual(saved);
      Vitest.expect(saveNotebook).toHaveBeenCalledTimes(1);
    }).pipe(provideHost({ saveNotebook }));
  });

  it.effect("an edit submitted during a save remains unsaved", () => {
    const saveStarted = Latch.makeUnsafe();
    const allowSave = Latch.makeUnsafe();
    const saveNotebook = () => Effect.andThen(saveStarted.open, allowSave.await);

    return Effect.gen(function* () {
      const notebook = yield* Notebook.Client;
      const id = (yield* create(notebook, "create")).id;
      const save = yield* Effect.forkChild(notebook.Save({ id, key: "save" }));
      yield* saveStarted.await;

      const edit = yield* Effect.forkChild(notebook.Edit(add(id, "a", "edit")), {
        startImmediately: true,
      });
      yield* allowSave.open;

      const saved = yield* Fiber.join(save);
      const edited = yield* Fiber.join(edit);
      Vitest.expect(edited.document.saved_etag).toBe(saved.document.etag);
      Vitest.expect(edited.document.etag).not.toBe(saved.document.etag);
    }).pipe(provideHost({ saveNotebook }));
  });

  it.effect("reloading the handlers preserves edits, cursors and retry replies", () =>
    Effect.gen(function* () {
      // Rebuild the handlers on the same database for each session.
      const freshClients = Effect.provide(Host.layer, { local: true });
      const first = yield* Effect.gen(function* () {
        const notebook = yield* Notebook.Client;
        const created = yield* create(notebook, "k1");
        const edited = yield* notebook.Edit(add(created.id, "a", "k2"));
        yield* notebook.Edit(add(created.id, "b", "k3"));
        return { created, edited, cursor: yield* cursor(notebook, created.id) };
      }).pipe(freshClients);

      yield* Effect.gen(function* () {
        const notebook = yield* Notebook.Client;
        const catalog = yield* Catalog.Client;
        const id = first.created.id;
        Vitest.expect(yield* catalog.Notebook({ id })).toEqual(first.created);
        Vitest.expect(yield* create(notebook, "k1")).toEqual(first.created);
        Vitest.expect(yield* notebook.Edit(add(id, "a", "k2"))).toEqual(first.edited);
        const next = yield* notebook.Edit(add(id, "c", "k4"));
        Vitest.expect(next.document.order).toEqual(["a", "b", "c"]);
        Vitest.expect(yield* since(notebook, id, first.cursor)).toMatchInlineSnapshot(`
          "cell c v4 (k4)
          document v4 [a, b, c] (k4)"
        `);
      }).pipe(freshClients);
    }),
  );
});
