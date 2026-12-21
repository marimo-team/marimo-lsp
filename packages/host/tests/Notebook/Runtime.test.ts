import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Exit, Latch, Layer, Queue, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import * as Vitest from "vite-plus/test";

import * as Catalog from "../../src/Catalog.ts";
import * as Host from "../../src/index.ts";
import * as Notebook from "../../src/Notebook.ts";
import * as Runtimes from "../../src/Runtimes/Rpcs.ts";
import * as FakeRuntimes from "../fake/Runtimes.ts";

const it = EffectVitest.makeMethods(Vitest.it);
const assert = EffectVitest.assert;

const readyReport = Runtimes.Report.cases.Ready.make({ marimoVersion: "0.26.1" });
const stoppedReport = Runtimes.Report.cases.Stopped.make({});

// Chai's array subset assertion ignores order and accepts extra events.
const assertEvents = (actual: ReadonlyArray<unknown>, expected: ReadonlyArray<unknown>) => {
  assert.lengthOf(actual, expected.length);
  for (const [index, event] of expected.entries()) {
    assert.containsSubset(actual[index], event, `event ${index}`);
  }
};

const readCatalogRuntimes = (catalog: typeof Catalog.Client.Service, cursor?: string) =>
  catalog.Events({ kinds: ["runtime"], cursor }).pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.runCollect,
  );

const layerDependencies = (layer: Layer.Layer<Runtimes.Service>) =>
  Layer.mergeAll(
    SqliteClient.layer({ filename: ":memory:" }),
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
    layer,
  );

const createNotebook = Effect.fnUntraced(function* (
  nextStart: Effect.Effect<FakeRuntimes.StartCommand>,
) {
  const client = yield* Notebook.Client;
  const host = yield* Host.Service;
  const project = Schemas.ProjectId.make("project");
  const id = Schemas.NotebookId.make("notebook");
  yield* host.registerProject({
    id: project,
    name: "Project",
    root: null,
    status: "indexed",
    message: null,
    operations: ["notebook.create"],
  });
  const notebook = yield* client.Create({ id, project, name: "Notebook", key: "create" });
  const events = yield* Stream.toQueue(client.Events({ id, kinds: ["runtime"] }), { capacity: 16 });
  const snapshot = yield* Queue.take(events);
  assert.strictEqual(snapshot.event, "ready");

  // Wait for the host to publish the ready runtime before returning the command.
  const startRuntime = Effect.gen(function* () {
    yield* client.Start({ id, key: "start" });
    const first = yield* nextStart;
    yield* Queue.offer(first.reports, readyReport);
    const startup = yield* Queue.takeN(events, 2);
    assert.containsSubset(startup[1], {
      data: { runtime: { id: first.runtime, state: { status: "ready" } } },
    });

    return first;
  });

  return { client, host, notebook, events, startRuntime };
});

const makeContext = Effect.fnUntraced(function* (options?: FakeRuntimes.Options) {
  const runtimes = yield* FakeRuntimes.make(options);
  const services = yield* Layer.build(
    Layer.provideMerge(Host.layer, layerDependencies(runtimes.layer)),
  );

  const opened = yield* Effect.provideContext(createNotebook(runtimes.nextStart), services);
  const catalog = Context.get(services, Catalog.Client);
  const sql = Context.get(services, SqlClient.SqlClient);

  return { ...opened, runtimes, catalog, sql };
});

it.effect("start commits before acceptance, retains early reports and reuses a live runtime", () =>
  Effect.gen(function* () {
    const accept = yield* Latch.make();
    const ctx = yield* makeContext({ acceptStart: accept.await });

    const start = yield* ctx.client.Start({ id: ctx.notebook.id, key: "start" });
    assert.containsSubset(start, {
      started: true,
      runtime: { notebook_id: ctx.notebook.id, state: { status: "starting", message: null } },
    });

    const command = yield* ctx.runtimes.nextStart;
    assert.deepStrictEqual(command.notebook, ctx.notebook);
    assert.strictEqual(command.runtime, start.runtime.id);
    const starting = yield* Queue.take(ctx.events);
    assert.containsSubset(starting, {
      data: { runtime: start.runtime, request_id: "start" },
    });

    yield* ctx.client.Rename({ id: ctx.notebook.id, key: "rename", name: "Still editable" });

    yield* Queue.offerAll(command.reports, [
      Runtimes.Report.cases.Starting.make({ message: "Loading" }),
      readyReport,
    ]);
    yield* accept.open;
    const loading = yield* Queue.take(ctx.events);
    assert.containsSubset(loading, {
      data: { runtime: { state: { status: "starting", message: "Loading" } }, request_id: "start" },
    });

    const running = {
      ...start.runtime,
      marimo_version: readyReport.marimoVersion,
      state: { status: "ready" },
    };
    const ready = yield* Queue.take(ctx.events);
    assert.containsSubset(ready, {
      data: { runtime: running, request_id: "start" },
    });

    const reuse = yield* ctx.client.Start({ id: ctx.notebook.id, key: "reuse" });
    assert.deepStrictEqual(reuse, {
      started: false,
      runtime: running,
    });

    const replay = yield* ctx.client.Start({ id: ctx.notebook.id, key: "start" });
    assert.deepStrictEqual(replay, start);
    const pendingStarts = yield* ctx.runtimes.pendingStartCount;
    assert.strictEqual(pendingStarts, 0);
  }),
);

it.effect(
  "restart publishes and starts the promised replacement only after the old runtime ends",
  () =>
    Effect.gen(function* () {
      const ctx = yield* makeContext();
      const first = yield* ctx.startRuntime;
      const listing = yield* Stream.toQueue(ctx.catalog.Events({ kinds: ["runtime"] }), {
        capacity: 8,
      });
      yield* Queue.takeN(listing, 2);

      const replacement = yield* ctx.client.Restart({ id: ctx.notebook.id, key: "restart" });
      assert.notStrictEqual(replacement.id, first.runtime);
      assert.strictEqual(replacement.state.status, "starting");
      const stop = yield* ctx.runtimes.nextStop;
      assert.strictEqual(stop, first.runtime);
      const pendingStarts = yield* ctx.runtimes.pendingStartCount;
      assert.strictEqual(pendingStarts, 0);

      yield* Queue.offerAll(first.reports, [readyReport, stoppedReport, readyReport]);

      const next = yield* ctx.runtimes.nextStart;
      assert.strictEqual(next.runtime, replacement.id);

      const transitions = [
        {
          event: "runtime",
          data: { runtime: { id: first.runtime, state: { status: "stopping" } } },
        },
        {
          event: "runtime",
          data: {
            runtime: {
              id: first.runtime,
              state: { status: "ended", outcome: { kind: "stopped" } },
            },
            request_id: "restart",
          },
        },
        { event: "runtime.removed", data: { id: first.runtime, request_id: "restart" } },
        { event: "runtime", data: { runtime: replacement, request_id: "restart" } },
      ];
      const notebookEvents = yield* Queue.takeN(ctx.events, 4);
      assertEvents(notebookEvents, transitions);
      const catalogEvents = yield* Queue.takeN(listing, 4);
      assertEvents(catalogEvents, transitions);
    }),
);

it.effect("a stop during restart cancels the replacement without sending another stop", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const first = yield* ctx.startRuntime;
    yield* ctx.client.Restart({ id: ctx.notebook.id, key: "restart" });
    const stop = yield* ctx.runtimes.nextStop;
    assert.strictEqual(stop, first.runtime);

    const stopping = yield* ctx.client.Stop({ id: ctx.notebook.id, key: "stop" });
    assert.strictEqual(stopping.state.status, "stopping");
    yield* Queue.offer(first.reports, Runtimes.Report.cases.Exited.make({ message: "Closed" }));
    const shutdown = yield* Queue.takeN(ctx.events, 2);
    assert.containsSubset(shutdown[1], {
      data: {
        runtime: { state: { status: "ended", outcome: { kind: "stopped" } } },
        request_id: "stop",
      },
    });

    const again = yield* Effect.flip(ctx.client.Stop({ id: ctx.notebook.id, key: "again" }));
    assert.strictEqual(again._tag, "NoRuntimeProblem");
    const pendingStops = yield* ctx.runtimes.pendingStopCount;
    assert.strictEqual(pendingStops, 0);
    const pendingStarts = yield* ctx.runtimes.pendingStartCount;
    assert.strictEqual(pendingStarts, 0);
  }),
);

it.effect("stop waits for the backend to accept a pending start", () =>
  Effect.gen(function* () {
    const accept = yield* Latch.make();
    const ctx = yield* makeContext({ acceptStart: accept.await });
    yield* ctx.client.Start({ id: ctx.notebook.id, key: "start" });
    const command = yield* ctx.runtimes.nextStart;

    yield* ctx.client.Stop({ id: ctx.notebook.id, key: "stop" });
    yield* TestClock.adjust(0);
    const pending = yield* ctx.runtimes.pendingStopCount;
    assert.strictEqual(pending, 0);

    yield* accept.open;
    const stop = yield* ctx.runtimes.nextStop;
    assert.strictEqual(stop, command.runtime);
  }),
);

it.effect("a lost report stream prevents accepting a stop or promising a replacement", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const first = yield* ctx.startRuntime;
    yield* Queue.end(first.reports);
    yield* TestClock.adjust(0);

    const restart = yield* Effect.flip(ctx.client.Restart({ id: ctx.notebook.id, key: "restart" }));
    const stop = yield* Effect.flip(ctx.client.Stop({ id: ctx.notebook.id, key: "stop" }));
    assert.strictEqual(restart._tag, "InternalProblem");
    assert.strictEqual(stop._tag, "InternalProblem");

    const changes = yield* Queue.size(ctx.events);
    assert.strictEqual(changes, 0);
  }),
);

it.effect("an unexpected exit reaches live readers without a request key", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const first = yield* ctx.startRuntime;
    yield* Queue.offer(
      first.reports,
      Runtimes.Report.cases.Exited.make({ message: "Lost the kernel" }),
    );

    const ended = yield* Queue.take(ctx.events);
    const outcome = { kind: "failed", message: "Lost the kernel" };
    assert.containsSubset(ended.data, {
      runtime: { id: first.runtime, state: { status: "ended", outcome } },
    });
    assert.strictEqual(ended.data.request_id, undefined);

    const next = yield* ctx.client.Start({ id: ctx.notebook.id, key: "retry" });
    assert.notStrictEqual(next.runtime.id, first.runtime);

    const removed = yield* Queue.take(ctx.events);
    assert.containsSubset(removed, {
      event: "runtime.removed",
      data: { id: first.runtime },
    });
  }),
);

it.effect("a rebuilt host follows an unlisted runtime and resumes its restart", () =>
  Effect.gen(function* () {
    const runtimes = yield* FakeRuntimes.make();
    const services = yield* Layer.build(layerDependencies(runtimes.layer));
    const provideFreshHost = Effect.provide(
      Layer.provide(Host.layer, Layer.succeedContext(services)),
      {
        local: true,
      },
    );

    const first = yield* Effect.gen(function* () {
      const ctx = yield* createNotebook(runtimes.nextStart);
      const command = yield* ctx.startRuntime;
      const sql = Context.get(services, SqlClient.SqlClient);
      const pending = yield* sql`SELECT runtime FROM host_runtime_requests`;
      assert.lengthOf(pending, 0);

      yield* ctx.host.unregisterNotebook(ctx.notebook.id);

      return command;
    }).pipe(Effect.scoped, provideFreshHost);

    const replacement = yield* Effect.gen(function* () {
      const client = yield* Notebook.Client;
      const runtime = yield* client.Restart({ id: first.notebook.id, key: "restart" });
      const stop = yield* runtimes.nextStop;
      assert.strictEqual(stop, first.runtime);

      return runtime;
    }).pipe(Effect.scoped, provideFreshHost);

    yield* Effect.gen(function* () {
      const stop = yield* runtimes.nextStop;
      assert.strictEqual(stop, first.runtime);

      yield* Queue.offer(first.reports, stoppedReport);

      const next = yield* runtimes.nextStart;
      assert.strictEqual(next.runtime, replacement.id);
    }).pipe(provideFreshHost);
  }),
);

it.effect("the next catalog update repairs a missed runtime removal", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const first = yield* ctx.startRuntime;
    const listing = readCatalogRuntimes(ctx.catalog);

    yield* ctx.sql`CREATE TRIGGER reject_removal BEFORE DELETE ON host_records
      WHEN OLD.stream = 'catalog' AND OLD.kind = 'runtime'
      BEGIN SELECT RAISE(ABORT, 'removal failed'); END`;

    const replacement = yield* ctx.client.Restart({ id: ctx.notebook.id, key: "restart" });
    yield* Queue.offer(first.reports, stoppedReport);

    const next = yield* ctx.runtimes.nextStart;
    const stale = yield* listing;
    assertEvents(stale, [{ data: { runtime: { id: first.runtime } } }, { event: "ready" }]);

    yield* ctx.sql`DROP TRIGGER reject_removal`;
    const changes = yield* Stream.toQueue(ctx.catalog.Events({ kinds: ["runtime"] }), {
      capacity: 8,
    });
    yield* Queue.takeN(changes, 2);
    yield* Queue.offer(next.reports, readyReport);
    const updates = yield* Queue.takeN(changes, 2);
    assertEvents(updates, [
      { event: "runtime.removed", data: { id: first.runtime } },
      { event: "runtime", data: { runtime: { id: replacement.id, state: { status: "ready" } } } },
    ]);

    const repaired = yield* listing;
    assertEvents(repaired, [{ data: { runtime: { id: replacement.id } } }, { event: "ready" }]);
  }),
);

for (const owner of ["notebook", "project"]) {
  it.effect(`runtime-only catalog readers see a removal when the ${owner} is withdrawn`, () =>
    Effect.gen(function* () {
      const ctx = yield* makeContext();
      const first = yield* ctx.startRuntime;
      const before = yield* readCatalogRuntimes(ctx.catalog);
      assertEvents(before, [{ data: { runtime: { id: first.runtime } } }, { event: "ready" }]);

      if (owner === "notebook") {
        yield* ctx.host.unregisterNotebook(ctx.notebook.id);
      } else {
        yield* ctx.host.unregisterProject(ctx.notebook.project_id);
      }

      const after = yield* readCatalogRuntimes(ctx.catalog);
      assertEvents(after, [{ event: "ready" }]);

      const replay = yield* readCatalogRuntimes(ctx.catalog, before[1].id);
      assertEvents(replay, [{ event: "runtime.removed", data: { id: first.runtime } }, ...after]);
    }),
  );
}

it.effect("an unlisted runtime survives registration and prevents deletion until it ends", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const listing = readCatalogRuntimes(ctx.catalog);
    yield* ctx.client.Start({ id: ctx.notebook.id, key: "start" });
    const first = yield* ctx.runtimes.nextStart;
    yield* ctx.host.unregisterNotebook(ctx.notebook.id);
    yield* Queue.offer(first.reports, readyReport);
    yield* Queue.takeN(ctx.events, 2);
    const withdrawn = yield* listing;
    assertEvents(withdrawn, [{ event: "ready" }]);
    const pendingStops = yield* ctx.runtimes.pendingStopCount;
    assert.strictEqual(pendingStops, 0);

    yield* ctx.host.registerNotebook(ctx.notebook);

    const registered = yield* listing;
    assertEvents(registered, [
      { data: { runtime: { id: first.runtime, state: { status: "ready" } } } },
      { event: "ready" },
    ]);

    const conflict = yield* Effect.flip(ctx.client.Delete({ id: ctx.notebook.id, key: "delete" }));
    assert.strictEqual(conflict._tag, "ConflictProblem");
    const stops = yield* ctx.runtimes.pendingStopCount;
    assert.strictEqual(stops, 0);

    yield* Queue.offer(first.reports, Runtimes.Report.cases.Exited.make({ message: null }));
    yield* Queue.take(ctx.events);
    yield* ctx.client.Delete({ id: ctx.notebook.id, key: "delete" });
    const deleted = yield* listing;
    assertEvents(deleted, [{ event: "ready" }]);
  }),
);

it.effect("rolling back a start receipt leaves no runtime or command", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();

    yield* ctx.sql`CREATE TRIGGER reject_start BEFORE INSERT ON host_receipts
      BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`;

    const failed = yield* Effect.exit(ctx.client.Start({ id: ctx.notebook.id, key: "start" }));
    assert.strictEqual(Exit.hasDies(failed), true);

    yield* ctx.sql`DROP TRIGGER reject_start`;

    const result = yield* ctx.client.Start({ id: ctx.notebook.id, key: "start" });
    assert.strictEqual(result.started, true);

    const command = yield* ctx.runtimes.nextStart;
    assert.strictEqual(command.runtime, result.runtime.id);
  }),
);
