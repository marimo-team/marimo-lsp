import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Context, Effect, Layer, Queue, Redacted, Schema, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http";
import { TestClock } from "effect/testing";
import * as Vitest from "vite-plus/test";

import * as Host from "../src/index.ts";
import * as FakeRuntimes from "./fake/Runtimes.ts";

const it = EffectVitest.makeMethods(Vitest.it);
const expect = Vitest.expect;

const testAuth = Layer.succeed(
  Protocol.Host.HostToken,
  Protocol.Host.HostToken.of({
    hostToken: (next, { credential }) =>
      Redacted.value(credential) === "test"
        ? next
        : Effect.fail(new Problems.UnauthorizedProblem()),
  }),
);

/** Gives each test its own host, shared by registration and the Fetch handler. */
const makeApp = Effect.gen(function* () {
  const runtimes = yield* FakeRuntimes.make();
  const services = yield* Layer.build(
    Host.layer.pipe(
      Layer.provideMerge([
        testAuth,
        runtimes.layer,
        SqliteClient.layer({ filename: ":memory:" }),
        Digest.layerWebCrypto,
        SecureRandom.layerWebCrypto,
        HttpServer.layerServices,
      ]),
    ),
  );
  const routes = Host.routes.pipe(Layer.provide(Layer.succeedContext(services)));
  const app = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(app.dispose));

  // Send real HTTP requests through the Fetch handler without opening a socket.
  const transport = Layer.succeed(FetchHttpClient.Fetch, (input, init) =>
    app.handler(new Request(input, init)),
  );
  const client = yield* HttpClient.HttpClient.pipe(
    Effect.provide(FetchHttpClient.layer.pipe(Layer.provide(transport))),
    Effect.map(
      HttpClient.mapRequest(HttpClientRequest.prependUrl("http://localhost/api/marimo/v1")),
    ),
  );
  const authenticated = client.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken("test")));
  return {
    host: Context.get(services, Host.Service),
    client: authenticated,
    anonymous: client,
    runtimes,
  };
});

const mutation = (key: string, body: unknown, headers: Record<string, string> = {}) => ({
  headers: { "idempotency-key": key, ...headers },
  body: HttpBody.jsonUnsafe(body),
});

const readNotebook = HttpClientResponse.schemaBodyJson(Schemas.Notebook);

/** Reads complete server-sent events through the cursor at the end of the snapshot. */
const readSnapshot = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toContain("text/event-stream");
  return yield* response.stream.pipe(
    Stream.decodeText(),
    Stream.pipeThroughChannel(Sse.decodeDataSchema(Schema.Json)),
    Stream.takeUntil((frame) => frame.event === "ready"),
    Stream.runCollect,
  );
});

it.effect("rejects unauthorized or invalid requests before starting an event stream", () =>
  Effect.gen(function* () {
    const app = yield* makeApp;
    const unauthorized = yield* app.anonymous.get("/events");
    const unknownKind = yield* app.client.get("/events?kinds=unknown");
    const missing = yield* app.client.get("/notebooks/missing/events");
    const emptyCursor = yield* app.client.get("/events", { headers: { "last-event-id": "" } });

    expect(unauthorized.status).toBe(401);
    expect(unknownKind.status).toBe(400);
    expect(missing.status).toBe(404);
    expect(emptyCursor.status).toBe(400);
  }),
);

const project = Schemas.Project.make({
  id: Schemas.ProjectId.make("temporary"),
  name: "Temporary",
  root: null,
  status: "indexed",
  message: null,
  operations: ["notebook.create"],
});

it.effect("runtime routes distinguish a new start, reuse, and a stop during startup", () =>
  Effect.gen(function* () {
    const assert = EffectVitest.assert;
    const app = yield* makeApp;
    yield* app.host.registerProject(project);
    const created = yield* app.client.post(
      "/notebooks",
      mutation("create", { project_id: project.id, name: "Report" }),
    );
    const notebook = yield* readNotebook(created);
    const path = `/notebooks/${notebook.id}/runtime`;

    const start = yield* app.client.put(
      path,
      mutation("start", { decisions: { environment: "default" } }),
    );
    assert.strictEqual(start.status, 202);
    const runtime = yield* HttpClientResponse.schemaBodyJson(Schemas.Runtime)(start);
    assert.strictEqual(runtime.state.status, "starting");

    const deletion = yield* app.client.del(`/notebooks/${notebook.id}`, {
      headers: { "idempotency-key": "delete" },
    });
    assert.strictEqual(deletion.status, 409);

    const reuse = yield* app.client.put(path, mutation("reuse", {}));
    assert.strictEqual(reuse.status, 200);
    const reused = yield* reuse.json;
    assert.deepStrictEqual(reused, runtime);

    const restart = yield* app.client.post(path + "/restart", mutation("restart", {}));
    assert.strictEqual(restart.status, 409);

    const stop = yield* app.client.del(path, { headers: { "idempotency-key": "stop" } });
    assert.strictEqual(stop.status, 202);
    const stopping = yield* stop.json;
    assert.containsSubset(stopping, { id: runtime.id, state: { status: "stopping" } });
  }),
);

const startRuntime = Effect.gen(function* () {
  const app = yield* makeApp;
  yield* app.host.registerProject(project);
  const created = yield* app.client.post(
    "/notebooks",
    mutation("create", { project_id: project.id, name: "Report" }),
  );
  const notebook = yield* readNotebook(created);
  const notebookPath = `/notebooks/${notebook.id}`;
  const runtimePath = notebookPath + "/runtime";
  const start = yield* app.client.put(runtimePath, mutation("start", {}));
  expect(start.status).toBe(202);
  const command = yield* app.runtimes.nextStart;
  yield* Queue.offer(command.reports, { _tag: "Ready", marimoVersion: null });
  yield* TestClock.adjust(0);
  return { ...app, notebookPath, runtimePath, reports: command.reports };
});

it.effect("queues cells, cancels one run and interrupts the runtime over HTTP", () =>
  Effect.gen(function* () {
    const ctx = yield* startRuntime;
    const edit = yield* ctx.client.post(
      ctx.notebookPath + "/edits",
      mutation("edit", { changes: [{ kind: "create_cell", cell: { id: "a", code: "42" } }] }),
    );
    expect(edit.status).toBe(200);
    const runs = ctx.runtimePath + "/runs";
    const stale = yield* ctx.client.post(
      runs,
      mutation("run", { cells: [{ id: "a", etag: "stale" }] }),
    );
    expect(stale.status).toBe(412);
    const accepted = yield* ctx.client.post(runs, mutation("run", { cells: [{ id: "a" }] }));
    expect(accepted.status).toBe(202);
    const run = yield* HttpClientResponse.schemaBodyJson(Schemas.Run)(accepted);
    expect(run.origin).toEqual({ kind: "cells", cell_ids: ["a"] });

    const cancel = yield* ctx.client.del(`${runs}/${run.id}`, {
      headers: { "idempotency-key": "cancel" },
    });
    expect(cancel.status).toBe(202);
    expect(yield* cancel.json).toEqual(run);
    const interrupt = yield* ctx.client.post(ctx.runtimePath + "/interrupt", {
      headers: { "idempotency-key": "interrupt" },
    });
    expect(interrupt.status).toBe(202);
    expect(yield* interrupt.json).toMatchObject({ id: run.runtime_id, state: { status: "ready" } });
    expect(yield* Queue.clear(ctx.runtimes.commands)).toMatchObject([
      { _tag: "Run", run },
      { _tag: "Cancel", run: run.id, requestId: "cancel" },
      { _tag: "Interrupt", requestId: "interrupt" },
    ]);
  }),
);

it.effect("answers a prompt from scratch code over HTTP", () =>
  Effect.gen(function* () {
    const ctx = yield* startRuntime;
    const response = yield* ctx.client.post(
      ctx.runtimePath + "/execute",
      mutation("execute", { code: "input()" }),
    );
    expect(response.status).toBe(202);
    const run = yield* HttpClientResponse.schemaBodyJson(Schemas.Run)(response);
    expect(run.origin).toEqual({ kind: "code", code: "input()" });
    const state = { status: "running", started_at: run.created_at } as const;
    const execution = Schemas.Execution.make({
      id: Schemas.ExecutionId.make("execution"),
      runtime_id: run.runtime_id,
      run_id: run.id,
      cell_id: null,
      caused_by_id: null,
      code_fingerprint: Schemas.CodeFingerprint.make("source-sha256:abc"),
      created_at: run.created_at,
      state,
    });
    const input = Schemas.Input.make({
      id: Schemas.ItemId.make("name"),
      execution_id: execution.id,
      seq: 0,
      prompt: "Name?",
      password: false,
      status: "pending",
    });
    yield* Queue.offerAll(ctx.reports, [
      { _tag: "Record", event: { event: "run", data: { run: { ...run, state } } } },
      { _tag: "Record", event: { event: "execution", data: { execution } } },
      { _tag: "Record", event: { event: "input", data: { input } } },
    ]);
    yield* TestClock.adjust(0);

    const reply = yield* ctx.client.post(
      `${ctx.runtimePath}/inputs/${input.id}/reply`,
      mutation("reply", { value: "Ada" }),
    );
    expect(reply.status).toBe(200);
    expect(yield* reply.json).toEqual({ ...input, status: "answered" });
    expect(yield* Queue.clear(ctx.runtimes.commands)).toEqual([
      { _tag: "Execute", runtime: run.runtime_id, run },
      { _tag: "Reply", runtime: run.runtime_id, input: input.id, value: "Ada" },
    ]);
  }),
);

it.effect("replays a successful create after its project is withdrawn", () =>
  Effect.gen(function* () {
    const app = yield* makeApp;
    yield* app.host.registerProject(project);
    const payload = { project_id: project.id, name: "Report" };
    const created = yield* app.client.post("/notebooks", mutation("original", payload));
    expect(created.status).toBe(201);

    yield* app.host.unregisterProject(project.id);
    const retry = yield* app.client.post("/notebooks", mutation("original", payload));
    const fresh = yield* app.client.post("/notebooks", mutation("new", payload));
    expect(retry.status).toBe(201);
    expect(yield* retry.json).toEqual(yield* created.json);
    expect(fresh.status).toBe(404);
  }),
);

it.effect("rejects creation in a file-backed project", () =>
  Effect.gen(function* () {
    const app = yield* makeApp;
    yield* app.host.registerProject({ ...project, root: "/workspace" });
    const response = yield* app.client.post(
      "/notebooks",
      mutation("create", { project_id: project.id, name: "Report" }),
    );
    expect(response.status).toBe(501);
  }),
);

it.effect("resumes a filtered stream after an edit and saves only the matching revision", () =>
  Effect.gen(function* () {
    const app = yield* makeApp;
    const catalog = yield* app.client
      .get("/events?kinds=project")
      .pipe(Effect.flatMap(readSnapshot));
    expect(catalog.map((frame) => frame.event)).toEqual(["project", "ready"]);
    const listing = yield* Schema.decodeUnknownEffect(Schema.Struct({ project: Schemas.Project }))(
      catalog[0].data,
    );
    const created = yield* app.client.post(
      "/notebooks",
      mutation("create", { project_id: listing.project.id, name: "Report" }),
    );
    expect(created.status).toBe(201);
    const notebook = yield* readNotebook(created);
    const path = "/notebooks/" + notebook.id;

    const events = path + "/events?kinds=cell";
    const before = yield* app.client.get(events).pipe(Effect.flatMap(readSnapshot));
    const cursor = before.at(-1)?.id;
    Vitest.assert.isDefined(cursor);

    const edit = yield* app.client.post(
      path + "/edits",
      mutation("edit", {
        changes: [{ kind: "create_cell", cell: { id: "a", code: "42" } }],
      }),
    );
    expect(edit.status).toBe(200);
    const result = yield* HttpClientResponse.schemaBodyJson(Schemas.EditResponse)(edit);
    const resumed = yield* app.client.get(events, { headers: { "last-event-id": cursor } });
    expect(yield* readSnapshot(resumed)).toMatchObject([
      { event: "cell", data: { request_id: "edit", cell: { code: "42" } } },
      { event: "ready" },
    ]);

    const stale = yield* app.client.post(
      path + "/save",
      mutation("save", {}, { "if-match": "stale" }),
    );
    expect(stale.status).toBe(412);
    const save = yield* app.client.post(
      path + "/save",
      mutation("save", {}, { "if-match": result.document.etag }),
    );
    expect(save.status).toBe(200);
  }),
);

it.effect("renames and deletes a notebook but rejects a file move", () =>
  Effect.gen(function* () {
    const app = yield* makeApp;
    yield* app.host.registerProject(project);
    const created = yield* app.client.post(
      "/notebooks",
      mutation("create", { project_id: project.id, name: "Report" }),
    );
    const notebook = yield* readNotebook(created);
    const path = "/notebooks/" + notebook.id;

    const rename = yield* app.client.patch(path, mutation("rename", { name: "Figures" }));
    expect(yield* rename.json).toMatchObject({ name: "Figures" });
    const move = yield* app.client.patch(path, mutation("move", { path: "other.py" }));
    expect(move.status).toBe(501);

    const deleted = yield* app.client.del(path, { headers: { "idempotency-key": "delete" } });
    expect(deleted.status).toBe(204);
    const missing = yield* app.client.get(path + "/events");
    expect(missing.status).toBe(404);
  }),
);
