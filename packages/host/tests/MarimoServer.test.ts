import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, makeMethods } from "@effect/vitest";
import { type Notebook as Protocol, Schemas } from "@marimo-team/host-protocol";
import { Context, Effect, FileSystem, Latch, Layer, Queue, Schema, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Vitest from "vite-plus/test";

import * as Host from "../src/index.ts";
import * as Notebook from "../src/Notebook.ts";
import * as Runtimes from "../src/Runtimes/Protocol.ts";

const it = makeMethods(Vitest.it);

const decodeStartup = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      port: Schema.Int,
      token: Schema.String,
    }),
  ),
);

const provision = Effect.fnUntraced(function* () {
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const path = NodePath.join(dir, "notebook.py");
  yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "uv",
      ["run", "--no-sync", "python", "extension/resources/host", path, "0.26.0"],
      {
        cwd: root,
        stdin: "pipe",
        stderr: "inherit",
        env: { XDG_STATE_HOME: dir, XDG_CONFIG_HOME: dir, PYTHONDONTWRITEBYTECODE: "1" },
        extendEnv: true,
        forceKillAfter: "5 seconds",
      },
    ),
  );

  yield* Effect.addFinalizer(() =>
    Stream.empty.pipe(
      Stream.run(child.stdin),
      Effect.andThen(child.exitStatus),
      Effect.timeout("5 seconds"),
      Effect.ignore,
    ),
  );

  const startup = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(decodeStartup),
  );

  return { url: `http://127.0.0.1:${startup.port}`, token: startup.token, sessionId: "vscode" };
}, Effect.orDie);

const layer = Layer.provide(Host.layer, [
  Host.Runtimes.fromMarimoServer({ provision }),
  SqliteClient.layer({ filename: ":memory:" }),
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
]).pipe(Layer.provide(NodeServices.layer));

const startNotebook = Effect.gen(function* () {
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
  yield* client.Create({ id, project, name: "Notebook", key: "create" });

  const events = yield* Stream.toQueue(client.Events({ id }), { capacity: 128 });

  const eventsUntil = Effect.fnUntraced(function* (done: (event: Protocol.StreamEvent) => boolean) {
    const seen: Protocol.StreamEvent[] = [];
    while (true) {
      const event = yield* Queue.take(events);
      seen.push(event);
      if (done(event)) {
        return seen;
      }

      if (event.event === "runtime") {
        const state = event.data.runtime.state;
        assert.notEqual(state.status, "ended", JSON.stringify(state));
      }

      if (event.event === "run" && event.data.run.state.status === "completed") {
        assert.fail(JSON.stringify(event.data.run));
      }
    }
  });

  const eventsUntilComplete = (run: typeof Schemas.Run.Type) =>
    eventsUntil(
      (event) =>
        event.event === "run" &&
        event.data.run.id === run.id &&
        event.data.run.state.status === "completed",
    );

  const start = yield* client.Start({ id, key: "start" });
  yield* eventsUntil(
    (event) => event.event === "runtime" && event.data.runtime.state.status === "ready",
  );

  return { client, id, runtime: start.runtime.id, eventsUntil, eventsUntilComplete };
});

it.live(
  "runs the submitted revision and shares its variables with scratch code",
  () =>
    Effect.gen(function* () {
      const ctx = yield* startNotebook;
      const id = ctx.id;
      const cell = Schemas.CellId.make("a");
      const edit = yield* ctx.client.Edit({
        id,
        key: "create-cell",
        changes: [{ kind: "create_cell", cell: { id: cell, code: "x = 41" } }],
      });

      const run = yield* ctx.client.Run({ id, key: "run", cells: [{ id: cell }] });
      yield* ctx.client.Edit({
        id,
        key: "update-cell",
        changes: [{ kind: "replace_cell", base_etag: "*", cell: { id: cell, code: "x = 99\nx" } }],
      });

      const results = yield* ctx.eventsUntilComplete(run);
      const event = results.find((event) => event.event === "execution");
      assert(event);
      assert.strictEqual(event.data.request_id, "run");
      assert.containsSubset(event.data.execution, {
        cell_id: cell,
        run_id: run.id,
        runtime_id: ctx.runtime,
        code_fingerprint: edit.cells[cell]?.code_fingerprint,
      });

      const variable = results.find((event) => event.event === "variable");
      assert.containsSubset(variable?.data.variable, {
        name: "x",
        execution_id: event.data.execution.id,
        revision: { execution_id: event.data.execution.id },
      });

      const scratch = yield* ctx.client.Execute({ id, key: "scratch", code: "x + 1" });
      const evaluation = yield* ctx.eventsUntilComplete(scratch);
      const value = evaluation.find((event) => event.event === "output");
      assert.include(value?.data.output.media?.data, "42");

      const rerun = yield* ctx.client.Run({ id, key: "rerun", cells: [{ id: cell }] });
      const updated = yield* ctx.eventsUntilComplete(rerun);
      const output = updated.find((event) => event.event === "output");
      assert.include(output?.data.output.media?.data, "99");
      assert.containsSubset(updated, [
        { event: "execution.removed", data: { id: event.data.execution.id } },
      ]);

      yield* ctx.client.Stop({ id, key: "stop" });
      const stopped = yield* ctx.eventsUntil(
        (event) => event.event === "runtime" && event.data.runtime.state.status === "ended",
      );
      assert.containsSubset(stopped, [
        { event: "runtime", data: { runtime: { state: { outcome: { kind: "stopped" } } } } },
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  45_000,
);

it.live(
  "reactive executions keep the kernel revision until the edited cell runs",
  () =>
    Effect.gen(function* () {
      const ctx = yield* startNotebook;
      const id = ctx.id;
      const a = Schemas.CellId.make("a");
      const b = Schemas.CellId.make("b");
      const c = Schemas.CellId.make("c");
      const initial = yield* ctx.client.Edit({
        id,
        key: "create-cells",
        changes: [
          { kind: "create_cell", cell: { id: a, code: "x = 1" } },
          { kind: "create_cell", cell: { id: b, code: "x + 1" } },
          { kind: "create_cell", cell: { id: c, code: "x * 2" } },
        ],
      });
      const run = yield* ctx.client.Run({
        id,
        key: "all",
        cells: [{ id: a }, { id: b }, { id: c }],
      });
      yield* ctx.eventsUntilComplete(run);

      // Python gives both spellings of c the same fingerprint.
      const edited = yield* ctx.client.Edit({
        id,
        key: "edit",
        changes: [
          { kind: "replace_cell", base_etag: "*", cell: { id: a, code: "x = 2" } },
          { kind: "replace_cell", base_etag: "*", cell: { id: b, code: "x + 100" } },
          { kind: "replace_cell", base_etag: "*", cell: { id: c, code: "x*2" } },
        ],
      });

      const partial = yield* ctx.client.Run({ id, key: "partial", cells: [{ id: a }] });
      const results = yield* ctx.eventsUntilComplete(partial);
      const executions = results
        .filter((event) => event.event === "execution")
        .map((event) => event.data.execution);
      for (const cell of [b, c]) {
        const dependent = executions.filter((execution) => execution.cell_id === cell);
        assert.isNotEmpty(dependent);
        for (const execution of dependent) {
          assert.strictEqual(execution.code_fingerprint, initial.cells[cell]?.code_fingerprint);
        }
      }

      const explicit = yield* ctx.client.Run({ id, key: "explicit", cells: [{ id: c }] });
      const updated = yield* ctx.eventsUntilComplete(explicit);
      assert.containsSubset(updated, [
        {
          event: "execution",
          data: { execution: { cell_id: c, code_fingerprint: edited.cells[c]?.code_fingerprint } },
        },
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  45_000,
);

it.live(
  "cancelling during document sync wins even if the server rejects the edit",
  () => {
    const editing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();

    return Effect.gen(function* () {
      const ctx = yield* startNotebook;
      const id = ctx.id;
      const cell = Schemas.CellId.make("a");
      yield* ctx.client.Edit({
        id,
        key: "edit",
        changes: [{ kind: "create_cell", cell: { id: cell, code: "42" } }],
      });
      const run = yield* ctx.client.Run({ id, key: "run", cells: [{ id: cell }] });
      yield* Effect.promise(() => editing.promise);
      yield* ctx.client.Cancel({ id, key: "cancel", run: run.id });
      resume.resolve();

      const results = yield* ctx.eventsUntilComplete(run);
      assert.containsSubset(results, [
        { event: "run", data: { run: { state: { outcome: { kind: "cancelled" } } } } },
      ]);
      assert.isFalse(results.some((event) => event.event === "execution"));
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
        if (url instanceof URL && url.pathname.endsWith("/edits")) {
          editing.resolve();
          await resume.promise;
          const changes = [{ kind: "delete_cell", id: "missing", base_etag: "*" }];
          return fetch(url, { ...init, body: JSON.stringify({ changes }) });
        }
        return fetch(url, init);
      }),
      Effect.scoped,
    );
  },
  45_000,
);

it.live(
  "routes replies and cancellations to the waiting Python prompt",
  () =>
    Effect.gen(function* () {
      const ctx = yield* startNotebook;
      const id = ctx.id;
      const isPendingInput = (event: Protocol.StreamEvent) =>
        event.event === "input" && event.data.input.status === "pending";

      const prompt = yield* ctx.client.Execute({ id, key: "prompt", code: 'input("Name?")' });
      const waiting = yield* ctx.eventsUntil(isPendingInput);
      const input = waiting.find((event) => event.event === "input");
      assert(input);

      yield* ctx.client.Reply({ id, key: "reply", input: input.data.input.id, value: "Ada" });
      const answered = yield* ctx.eventsUntilComplete(prompt);
      const answer = answered.find((event) => event.event === "output");
      assert.include(answer?.data.output.media?.data, "Ada");

      const blocked = yield* ctx.client.Execute({ id, key: "waiting", code: "input()" });
      yield* ctx.eventsUntil(isPendingInput);
      yield* ctx.client.Cancel({ id, key: "cancel", run: blocked.id });
      const cancelled = yield* ctx.eventsUntilComplete(blocked);
      assert.containsSubset(cancelled, [
        { event: "input", data: { request_id: "cancel", input: { status: "cancelled" } } },
      ]);

      const next = yield* ctx.client.Execute({ id, key: "next", code: "input()" });
      yield* ctx.eventsUntil(isPendingInput);
      yield* ctx.client.Interrupt({ id, key: "interrupt" });
      const interrupted = yield* ctx.eventsUntilComplete(next);
      assert.containsSubset(interrupted, [
        { event: "input", data: { request_id: "interrupt", input: { status: "cancelled" } } },
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  45_000,
);

it.effect("stopping during startup releases the server before reporting Stopped", () =>
  Effect.gen(function* () {
    const starting = yield* Latch.make();
    const released = yield* Latch.make();
    const runtimes = Host.Runtimes.fromMarimoServer({
      provision: () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => released.open);
          yield* starting.open;
          return yield* Effect.never;
        }),
    });
    const backend = Context.get(yield* Layer.build(runtimes), Runtimes.Service);
    const runtime = Schemas.RuntimeId.make("runtime");
    yield* backend.submit({
      _tag: "Start",
      runtime,
      notebook: {
        id: Schemas.NotebookId.make("notebook"),
        project_id: Schemas.ProjectId.make("project"),
        path: null,
        name: "Notebook",
        modified_at: null,
        operations: [],
      },
    });

    yield* starting.await;
    yield* backend.submit({ _tag: "Stop", runtime });
    const reports = yield* Stream.runCollect(backend.reports(runtime));
    assert.deepStrictEqual(reports, [{ _tag: "Stopped" }]);
    assert.isTrue(released.isOpen());
  }),
);
