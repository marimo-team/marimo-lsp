import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import * as Protocol from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect";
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
import * as Vitest from "vite-plus/test";

import * as Host from "../src/index.ts";
import * as FakeRuntimes from "./fake/Runtimes.ts";

const it = EffectVitest.makeMethods(Vitest.it);
const expect = Vitest.expect;

const testAuth = Layer.succeed(
  Protocol.HostToken,
  Protocol.HostToken.of({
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
  return { host: Context.get(services, Host.Service), client: authenticated, anonymous: client };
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
