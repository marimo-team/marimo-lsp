import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import { Schemas } from "@marimo-team/host-protocol";
import { Array, Context, Effect, Exit, Latch, Layer, Queue, Stream } from "effect";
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
  runtimes: Effect.Success<ReturnType<typeof FakeRuntimes.make>>,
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
  const kinds = ["runtime", "run", "execution", "output", "console", "variable", "input"] as const;
  const events = yield* Stream.toQueue(client.Events({ id, kinds }), { capacity: 16 });
  const snapshot = yield* Queue.take(events);
  assert.strictEqual(snapshot.event, "ready");

  // Wait for the host to publish the ready runtime before returning the command.
  const startRuntime = Effect.gen(function* () {
    yield* client.Start({ id, key: "start" });
    const first = yield* runtimes.nextStart;
    yield* Queue.offer(first.reports, readyReport);
    const startup = yield* Queue.takeN(events, 2);
    assert.containsSubset(startup[1], {
      data: { runtime: { id: first.runtime, state: { status: "ready" } } },
    });

    return first;
  });

  const readRun = (run: typeof Schemas.RunId.Type) =>
    client.Events({ id, run }).pipe(
      Stream.takeUntil((event) => event.event === "ready"),
      Stream.runCollect,
    );

  // Block acceptance in the fake so only the first request reaches the backend.
  const queueTwoRuns = Effect.gen(function* () {
    const start = yield* startRuntime;
    yield* host.registerNotebook({ ...notebook, operations: ["runtime.execute", "runtime.stop"] });
    const first = { id, key: "first", code: "1" };
    const second = { id, key: "second", code: "2" };
    yield* client.Execute(first);
    const submitted = yield* runtimes.nextExecute;
    yield* client.Execute(second);
    return { start, first, second, submitted };
  });

  return { client, host, notebook, events, startRuntime, readRun, queueTwoRuns };
});

const makeContext = Effect.fnUntraced(function* (options?: FakeRuntimes.Options) {
  const runtimes = yield* FakeRuntimes.make(options);
  const services = yield* Layer.build(
    Layer.provideMerge(Host.layer, layerDependencies(runtimes.layer)),
  );

  const opened = yield* Effect.provideContext(createNotebook(runtimes), services);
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
      const ctx = yield* createNotebook(runtimes);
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

    yield* ctx.sql`
      CREATE TRIGGER reject_removal
      BEFORE DELETE ON host_records
      WHEN OLD.stream = 'catalog' AND OLD.kind = 'runtime'
      BEGIN
        SELECT RAISE(ABORT, 'removal failed');
      END
    `;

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

    yield* ctx.sql`
      CREATE TRIGGER reject_start
      BEFORE INSERT ON host_receipts
      BEGIN
        SELECT RAISE(ABORT, 'receipt unavailable');
      END
    `;

    const failed = yield* Effect.exit(ctx.client.Start({ id: ctx.notebook.id, key: "start" }));
    assert.strictEqual(Exit.hasDies(failed), true);

    yield* ctx.sql`DROP TRIGGER reject_start`;

    const result = yield* ctx.client.Start({ id: ctx.notebook.id, key: "start" });
    assert.strictEqual(result.started, true);

    const command = yield* ctx.runtimes.nextStart;
    assert.strictEqual(command.runtime, result.runtime.id);
  }),
);

const record = (event: Runtimes.ExecutionEvent) => Runtimes.Report.cases.Record.make({ event });

const makeCellRun = (command: FakeRuntimes.StartCommand) => {
  const startedAt = Schemas.Timestamp.make("2026-12-21T12:00:00Z");
  const run = Schemas.Run.make({
    id: Schemas.RunId.make(`run_${command.runtime}`),
    notebook_id: command.notebook.id,
    runtime_id: command.runtime,
    created_at: startedAt,
    origin: { kind: "runtime" },
    state: { status: "running", started_at: startedAt },
  });
  const execution = Schemas.Execution.make({
    id: Schemas.ExecutionId.make(`execution_${command.runtime}`),
    runtime_id: command.runtime,
    run_id: run.id,
    cell_id: Schemas.CellId.make("cell"),
    caused_by_id: null,
    code_fingerprint: Schemas.CodeFingerprint.make("source-sha256:abc"),
    created_at: startedAt,
    state: { status: "running", started_at: startedAt },
  });
  const input = Schemas.Input.make({
    id: Schemas.ItemId.make(`input_${command.runtime}`),
    execution_id: execution.id,
    seq: 0,
    prompt: "Name?",
    password: false,
    status: "pending",
  });
  const reports = [
    record({
      event: "run",
      id: "inner",
      data: { run, request_id: "inner", time: startedAt },
    }),
    record({ event: "execution", data: { execution } }),
  ];

  const output = Schemas.Output.make({
    id: Schemas.ItemId.make(`output_${command.runtime}`),
    execution_id: execution.id,
    media: { mimetype: "text/plain", data: "42" },
  });
  const variable = Schemas.Variable.make({
    id: Schemas.ItemId.make(`variable_${command.runtime}`),
    execution_id: execution.id,
    name: "x",
    revision: { execution_id: execution.id, update: 0 },
    preview: null,
    type: null,
  });
  const outputReport = record({ event: "output", data: { output } });
  const variableReport = record({ event: "variable", data: { variable } });

  const completed = {
    status: "completed",
    started_at: startedAt,
    completed_at: startedAt,
    outcome: { kind: "succeeded" },
  } as const;
  const completedExecution = { ...execution, state: { ...completed, depends_on: {} } };
  const completion = [
    record({ event: "execution", data: { execution: completedExecution } }),
    record({ event: "run", data: { run: { ...run, state: completed } } }),
  ];

  return {
    run,
    execution,
    input,
    variable,
    reports,
    outputReport,
    variableReport,
    completedExecution,
    completed,
    completion,
  };
};

it.effect("cell runs wait for scratch submissions and keep the accepted document", () =>
  Effect.gen(function* () {
    const accept = yield* Latch.make();
    const ctx = yield* makeContext({ acceptExecute: accept.await });
    const id = ctx.notebook.id;
    const start = yield* ctx.startRuntime;
    const a = Schemas.CellId.make("a");
    const b = Schemas.CellId.make("b");
    const edit = yield* ctx.client.Edit({
      id,
      key: "create-cells",
      changes: [
        { kind: "create_cell", cell: { id: a, code: "x" } },
        { kind: "create_cell", cell: { id: b, code: "x = 42" } },
        { kind: "set_order", base_etag: "*", order: [b, a] },
      ],
    });
    yield* ctx.host.registerNotebook({ ...ctx.notebook, operations: ["runtime.execute"] });
    const scratch = yield* ctx.client.Execute({ id, key: "scratch", code: "print(1)" });
    const command = yield* ctx.runtimes.nextExecute;
    assert.containsSubset(command, { runtime: start.runtime, run: scratch });
    assert.deepStrictEqual(scratch.origin, { kind: "code", code: "print(1)" });

    const version = yield* Effect.fromNullishOr(edit.cells[a]);
    const request = { id, key: "run", cells: [{ id: a, etag: version.etag }] };
    const denied = yield* Effect.flip(ctx.client.Run(request));
    assert.strictEqual(denied._tag, "ForbiddenProblem");

    yield* ctx.host.registerNotebook({
      ...ctx.notebook,
      operations: ["notebook.edit", "runtime.run"],
    });
    const run = yield* ctx.client.Run(request);
    yield* ctx.client.Edit({
      id,
      key: "replace",
      changes: [{ kind: "replace_cell", base_etag: "*", cell: { id: a, code: "x + 1" } }],
    });
    assertEvents(yield* Queue.takeN(ctx.events, 2), [
      {
        event: "run",
        data: { request_id: "scratch", run: { id: scratch.id, state: { status: "queued" } } },
      },
      {
        event: "run",
        data: { request_id: "run", run: { id: run.id, state: { status: "queued" } } },
      },
    ]);
    assert.strictEqual(yield* ctx.runtimes.pendingRunCount, 0);
    yield* accept.open;
    const submitted = yield* ctx.runtimes.nextRun;
    assertEvents(yield* ctx.readRun(run.id), [
      { event: "run", data: { run, request_id: request.key } },
      { event: "ready" },
    ]);
    assert.deepStrictEqual(run.origin, { kind: "cells", cell_ids: [a] });
    assert.deepStrictEqual(submitted.run, run);
    assert.deepStrictEqual(yield* ctx.client.Run(request), run);
    assert.deepStrictEqual(
      submitted.cells.map((cell) => [cell.id, cell.code]),
      [
        [b, "x = 42"],
        [a, "x"],
      ],
    );

    const changed = yield* Effect.flip(
      ctx.client.Run({ ...request, key: "changed", cells: [{ id: b }, ...request.cells] }),
    );
    assert.containsSubset(changed, {
      _tag: "PreconditionFailedProblem",
      index: 1,
      cell: { id: a, code: "x + 1" },
    });
  }),
);

it.effect("stop cancels queued work even if the runtime rejects the in-flight command", () =>
  Effect.gen(function* () {
    const accept = yield* Latch.make();
    const ctx = yield* makeContext({
      acceptExecute: Effect.andThen(
        accept.await,
        Effect.fail(new Runtimes.Unavailable({ message: "Stopping" })),
      ),
    });
    const runs = yield* ctx.queueTwoRuns;
    yield* ctx.client.Stop({ id: ctx.notebook.id, key: "stop" });
    yield* ctx.runtimes.nextStop;
    yield* accept.open;
    yield* TestClock.adjust(0);
    assert.strictEqual(yield* ctx.runtimes.pendingExecuteCount, 0);
    yield* Queue.offer(runs.start.reports, stoppedReport);
    yield* Stream.fromQueue(ctx.events).pipe(
      Stream.takeUntil(
        (event) => event.event === "runtime" && event.data.runtime.state.status === "ended",
      ),
      Stream.runDrain,
    );
    for (const request of [runs.first, runs.second]) {
      const retry = yield* ctx.client.Execute(request);
      assert.containsSubset(retry.state, { outcome: { kind: "cancelled" } });
    }
  }),
);

it.effect("an exit fails runs still waiting for acceptance", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext({ acceptExecute: Effect.never });
    const runs = yield* ctx.queueTwoRuns;
    yield* Queue.offer(
      runs.start.reports,
      Runtimes.Report.cases.Exited.make({ message: "Lost the kernel" }),
    );
    yield* Stream.fromQueue(ctx.events).pipe(
      Stream.takeUntil((event) => event.event === "runtime"),
      Stream.runDrain,
    );
    for (const request of [runs.first, runs.second]) {
      const retry = yield* ctx.client.Execute(request);
      assert.containsSubset(retry.state, {
        outcome: { kind: "failed", message: "Lost the kernel" },
      });
    }
  }),
);

it.effect("closing a host fails unsent runs and leaves submitted work with the runtime", () =>
  Effect.gen(function* () {
    const runtimes = yield* FakeRuntimes.make({ acceptExecute: Effect.never });
    const services = yield* Layer.build(layerDependencies(runtimes.layer));
    const provideFreshHost = Effect.provide(
      Layer.provide(Host.layer, Layer.succeedContext(services)),
      { local: true },
    );

    const runs = yield* Effect.gen(function* () {
      const ctx = yield* createNotebook(runtimes);
      return yield* ctx.queueTwoRuns;
    }).pipe(Effect.scoped, provideFreshHost);

    yield* Effect.gen(function* () {
      const client = yield* Notebook.Client;
      const lost = yield* client.Execute(runs.second);
      assert.containsSubset(lost.state, { outcome: { kind: "failed" }, started_at: null });
      const run = runs.submitted.run;
      const running = { ...run, state: { status: "running", started_at: run.created_at } } as const;
      yield* Queue.offer(runs.start.reports, record({ event: "run", data: { run: running } }));
      yield* client.Events({ id: runs.first.id, run: run.id }).pipe(
        Stream.takeUntil(
          (event) => event.event === "run" && event.data.run.state.status === "running",
        ),
        Stream.runDrain,
      );
      assert.deepStrictEqual(yield* client.Execute(runs.first), running);
      const next = yield* client.Execute({ ...runs.first, key: "third", code: "3" });
      assert.strictEqual((yield* runtimes.nextExecute).run.id, next.id);
    }).pipe(provideFreshHost);
  }),
);

it.effect("a rejected run stays failed when the report stream closes during a save", () =>
  Effect.gen(function* () {
    const reject = yield* Latch.make();
    const saving = yield* Latch.make();
    const release = yield* Latch.make();
    const runtimes = yield* FakeRuntimes.make({
      acceptExecute: Effect.andThen(
        reject.await,
        Effect.fail(new Runtimes.Unavailable({ message: "Queue full" })),
      ),
    });

    const storage = Layer.succeed(Host.Storage, {
      loadNotebook: () => Effect.die("Unexpected load"),
      saveNotebook: () => Effect.andThen(saving.open, release.await),
    });
    const services = yield* Layer.build(
      Layer.provide(Host.layer, [layerDependencies(runtimes.layer), storage]),
    );
    const ctx = yield* Effect.provideContext(createNotebook(runtimes), services);
    yield* ctx.host.registerNotebook({
      ...ctx.notebook,
      operations: ["runtime.start", "runtime.execute", "notebook.save"],
    });
    const request = { id: ctx.notebook.id, key: "scratch", code: "1" };
    const missing = yield* Effect.flip(ctx.client.Execute(request));
    assert.strictEqual(missing._tag, "NoRuntimeProblem");

    const start = yield* ctx.startRuntime;
    const queued = yield* ctx.client.Execute(request);
    yield* runtimes.nextExecute;

    yield* Effect.forkScoped(ctx.client.Save({ id: ctx.notebook.id, key: "save" }));
    yield* saving.await;
    yield* reject.open;
    yield* TestClock.adjust(0);
    yield* Queue.end(start.reports);
    yield* TestClock.adjust(0);
    yield* release.open;

    const changes = yield* Queue.takeN(ctx.events, 2);
    const retry = yield* ctx.client.Execute(request);
    assert.containsSubset(retry, {
      id: queued.id,
      state: {
        status: "completed",
        started_at: null,
        outcome: { kind: "failed", message: "Queue full" },
      },
    });
    assertEvents(changes, [
      { event: "run", data: { run: queued } },
      { event: "run", data: { run: retry, request_id: request.key } },
    ]);
    const snapshot = yield* ctx.readRun(queued.id);
    assert.deepStrictEqual(snapshot[0].data, { run: retry });
  }),
);

it.effect("early reports advance the original run and retries survive result removal", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext({ acceptExecute: Effect.never });
    const command = yield* ctx.startRuntime;
    const id = ctx.notebook.id;
    yield* ctx.host.registerNotebook({ ...ctx.notebook, operations: ["runtime.execute"] });
    const request = { id, key: "scratch", code: "42" };
    const run = yield* ctx.client.Execute(request);
    yield* ctx.runtimes.nextExecute;
    const work = makeCellRun(command);
    const execution = {
      ...work.completedExecution,
      run_id: run.id,
      cell_id: null,
    };
    const running = { ...run, state: work.run.state };
    const completed = { ...run, state: work.completed };
    yield* Queue.offerAll(command.reports, [
      record({ event: "run", data: { run: { ...work.run, id: run.id } } }),
      record({ event: "run", data: { run } }),
      record({ event: "execution", data: { execution } }),
      work.outputReport,
      record({ event: "run", data: { run: completed } }),
      record({ event: "run", data: { run: running } }),
      record({ event: "run.removed", data: { id: run.id } }),
      record({ event: "execution.removed", data: { id: execution.id } }),
    ]);
    const changes = yield* Queue.takeN(ctx.events, 7);
    assertEvents(changes, [
      { event: "run", data: { run } },
      { event: "run", data: { run: running } },
      { event: "execution" },
      { event: "output" },
      { event: "run", data: { run: completed } },
      { event: "run.removed" },
      { event: "execution.removed" },
    ]);
    for (const change of changes) {
      assert.strictEqual(change.data.request_id, request.key, change.event);
    }
    assert.deepStrictEqual(yield* ctx.client.Execute(request), completed);
  }),
);

it.effect("an earlier run cannot overwrite the reply for a reused key", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const start = yield* ctx.startRuntime;
    yield* ctx.host.registerNotebook({ ...ctx.notebook, operations: ["runtime.execute"] });
    const request = { id: ctx.notebook.id, key: "scratch", code: "1" };
    const first = yield* ctx.client.Execute(request);
    yield* TestClock.adjust("5 minutes");
    const second = yield* ctx.client.Execute(request);
    assert.notStrictEqual(first.id, second.id);

    const run = { ...first, state: { status: "running", started_at: first.created_at } } as const;
    yield* Queue.offer(start.reports, record({ event: "run", data: { run } }));
    yield* Queue.takeN(ctx.events, 3);
    assert.deepStrictEqual(yield* ctx.client.Execute(request), second);
  }),
);

it.effect("removing a run preserves results until the execution is removed", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const command = yield* ctx.startRuntime;
    const work = makeCellRun(command);
    const executionId = work.execution.id;

    const entry = Schemas.Console.make({
      id: Schemas.ItemId.make("console"),
      execution_id: executionId,
      seq: 0,
      content: { kind: "text", stream: "stdout", text: "Hello" },
    });
    const readRun = ctx.readRun(work.run.id);

    yield* Queue.offerAll(command.reports, [
      ...work.reports,
      record({ event: "console", data: { console: entry } }),
      work.outputReport,
      work.variableReport,
      ...work.completion,
    ]);
    const changes = yield* Queue.takeN(ctx.events, 7);
    assert.isString(changes[0].id);
    assert.isString(changes[0].data.time);
    assert.notStrictEqual(changes[0].id, "inner");
    assert.notStrictEqual(changes[0].data.time, work.run.created_at);
    assert.strictEqual(changes[0].data.request_id, undefined);

    const results = yield* readRun;
    const kinds = Array.map(results, (event) => event.event);
    assert.sameMembers(kinds, ["run", "execution", "output", "console", "variable", "ready"]);

    yield* Queue.offerAll(command.reports, [
      record({ event: "console.removed", data: { id: entry.id } }),
      record({ event: "variable.removed", data: { id: work.variable.id } }),
      record({ event: "run.removed", data: { id: work.run.id } }),
    ]);
    yield* Queue.takeN(ctx.events, 3);
    const retained = yield* readRun;
    assertEvents(retained, [{ event: "execution" }, { event: "output" }, { event: "ready" }]);

    const removal = record({ event: "execution.removed", data: { id: executionId } });
    yield* Queue.offer(command.reports, removal);
    yield* Queue.take(ctx.events);
    const cleared = yield* readRun;
    assertEvents(cleared, [{ event: "ready" }]);
  }),
);

it.effect("a rerun after restart keeps the old output until a replacement finishes", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const first = yield* ctx.startRuntime;
    const original = makeCellRun(first);

    yield* Queue.offerAll(first.reports, [
      ...original.reports,
      original.outputReport,
      original.variableReport,
      ...original.completion,
    ]);
    yield* Queue.takeN(ctx.events, 6);

    yield* ctx.client.Restart({ id: ctx.notebook.id, key: "restart" });
    yield* Queue.offer(first.reports, stoppedReport);
    const second = yield* ctx.runtimes.nextStart;
    const next = makeCellRun(second);
    const attempt = Schemas.Execution.make({
      ...next.execution,
      id: Schemas.ExecutionId.make("attempt"),
      state: { status: "queued" },
    });
    const skipped = Schemas.Execution.make({
      ...attempt,
      state: {
        status: "completed",
        started_at: null,
        completed_at: next.run.created_at,
        depends_on: {},
        outcome: { kind: "skipped", reason: "superseded", message: "Edited", related: [] },
      },
    });
    yield* Queue.offerAll(second.reports, [
      readyReport,
      record({ event: "run", data: { run: { ...next.run, state: { status: "queued" } } } }),
      record({ event: "execution", data: { execution: attempt } }),
      record({ event: "execution", data: { execution: skipped } }),
      ...next.reports,
    ]);
    const rerun = yield* Stream.fromQueue(ctx.events).pipe(
      Stream.dropWhile((event) => event.event !== "run"),
      Stream.takeUntil(
        (event) => event.event === "execution" && event.data.execution.id === next.execution.id,
      ),
      Stream.runCollect,
    );
    assertEvents(rerun, [
      { event: "run" },
      { event: "variable.removed", data: { id: original.variable.id } },
      { event: "execution", data: { execution: attempt } },
      { event: "execution", data: { execution: skipped } },
      { event: "execution.removed", data: { id: attempt.id } },
      { event: "run" },
      { event: "execution", data: { execution: next.execution } },
    ]);

    const retained = yield* ctx.readRun(original.run.id);
    assert.containsSubset(retained, [{ data: { output: { media: { data: "42" } } } }]);

    yield* Queue.offerAll(second.reports, [
      record({ event: "execution.removed", data: { id: attempt.id } }),
      ...next.completion,
    ]);
    const finished = yield* Stream.fromQueue(ctx.events).pipe(
      Stream.takeUntil((event) => event.event === "run"),
      Stream.runCollect,
    );
    assertEvents(finished, [
      { event: "execution", data: { execution: next.completedExecution } },
      { event: "execution.removed", data: { id: original.execution.id } },
      { event: "run" },
    ]);
  }),
);

it.effect("a crash retires only the previous result when a rerun arrives first", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const command = yield* ctx.startRuntime;
    const work = makeCellRun(command);
    const previous = Schemas.Execution.make({
      ...work.completedExecution,
      id: Schemas.ExecutionId.make("previous"),
      run_id: Schemas.RunId.make("previous"),
    });
    const otherCell = Schemas.Execution.make({
      ...previous,
      id: Schemas.ExecutionId.make("other"),
      cell_id: Schemas.CellId.make("other"),
    });

    yield* Queue.offerAll(command.reports, [
      ...work.reports,
      record({ event: "execution", data: { execution: previous } }),
      record({ event: "execution", data: { execution: otherCell } }),
      Runtimes.Report.cases.Exited.make({ message: "Kernel crashed" }),
    ]);
    yield* Stream.fromQueue(ctx.events).pipe(
      Stream.takeUntil((event) => event.event === "runtime"),
      Stream.runDrain,
    );

    const executions = yield* ctx.client.Events({ id: ctx.notebook.id, kinds: ["execution"] }).pipe(
      Stream.takeWhile((event) => event.event !== "ready"),
      Stream.runCollect,
    );
    assert.lengthOf(executions, 2);
    assert.containsSubset(executions, [
      { data: { execution: otherCell } },
      { data: { execution: { id: work.execution.id, state: { outcome: { kind: "failed" } } } } },
    ]);
  }),
);

it.effect("an exit closes prompts, fails running work and cancels queued executions", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const command = yield* ctx.startRuntime;
    const work = makeCellRun(command);
    const queuedExecution = Schemas.Execution.make({
      ...work.execution,
      id: Schemas.ExecutionId.make("queued"),
      cell_id: Schemas.CellId.make("next"),
      state: { status: "queued" },
    });

    yield* Queue.offerAll(command.reports, [
      ...work.reports,
      record({ event: "execution", data: { execution: queuedExecution } }),
      record({ event: "input", data: { input: work.input } }),
      record({ event: "run.removed", data: { id: work.run.id } }),
      record({ event: "execution.removed", data: { id: work.execution.id } }),
      Runtimes.Report.cases.Exited.make({ message: "Kernel crashed" }),
    ]);
    yield* Queue.takeN(ctx.events, 4);
    const changes = yield* Queue.takeN(ctx.events, 5);
    assert.containsSubset(changes[0], { event: "input", data: { input: { status: "cancelled" } } });

    const failed = {
      status: "completed",
      started_at: work.run.created_at,
      outcome: { kind: "failed", error: { kind: "internal", message: "Kernel crashed" } },
    };
    const cancelled = { status: "completed", started_at: null, outcome: { kind: "cancelled" } };
    assert.containsSubset(changes.slice(1, 3), [
      { data: { execution: { id: work.execution.id, state: failed } } },
      { data: { execution: { id: queuedExecution.id, state: cancelled } } },
    ]);

    const outcome = { kind: "failed", message: "Kernel crashed" };
    assertEvents(changes.slice(3), [
      { event: "run", data: { run: { state: { status: "completed", outcome } } } },
      { event: "runtime", data: { runtime: { state: { status: "ended" } } } },
    ]);
  }),
);

it.effect("restart cancels prompts and retains the interrupted work", () =>
  Effect.gen(function* () {
    const ctx = yield* makeContext();
    const first = yield* ctx.startRuntime;
    const original = makeCellRun(first);
    yield* Queue.offerAll(first.reports, [
      ...original.reports,
      record({ event: "input", data: { input: original.input } }),
    ]);
    yield* Queue.takeN(ctx.events, 3);

    yield* ctx.client.Restart({ id: ctx.notebook.id, key: "restart" });
    const stopping = yield* Queue.takeN(ctx.events, 2);
    assert.containsSubset(stopping[1].data, {
      request_id: "restart",
      input: { status: "cancelled" },
    });

    const input = { ...original.input, id: Schemas.ItemId.make("late"), seq: 1 };
    yield* Queue.offerAll(first.reports, [
      record({ event: "input", data: { input: { ...original.input, status: "cancelled" } } }),
      record({ event: "input", data: { input } }),
      stoppedReport,
    ]);
    const latePrompt = yield* Queue.take(ctx.events);
    assert.containsSubset(latePrompt.data, {
      request_id: "restart",
      input: { id: input.id, status: "cancelled" },
    });

    yield* ctx.runtimes.nextStart;
    const snapshot = yield* ctx.readRun(original.run.id);
    const cancelled = { status: "completed", outcome: { kind: "cancelled" } };
    assert.containsSubset(snapshot, [
      { data: { execution: { state: cancelled } } },
      { data: { run: { state: cancelled } } },
      { data: { input: { id: original.input.id, status: "cancelled" } } },
    ]);
  }),
);
