import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect } from "@effect/vitest";
import * as Server from "@marimo-team/host";
import * as Protocol from "@marimo-team/host-protocol/Host";
import type * as NotebookProtocol from "@marimo-team/host-protocol/Notebook";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as S from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  HashMap,
  Layer,
  Option,
  Queue,
  Redacted,
  Result,
  Scope,
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpEffect,
  HttpRouter,
  HttpServer,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { TestClock } from "effect/testing";

import * as Host from "../../src/client/Host.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const record = S.HostRecord.make({
  version: 1,
  name: "Test",
  process: { pid: 1, started_at: S.Timestamp.make("2026-01-01T00:00:00Z") },
  url: "http://127.0.0.1:2718/api/marimo/v1",
  token: "secret",
});

const project = S.Project.make({
  id: S.ProjectId.make("reports"),
  name: "Reports",
  root: null,
  status: "indexed",
  message: null,
  operations: [],
});

const notebookId = S.NotebookId.make("sales");

const registerNotebook = Effect.gen(function* () {
  const server = yield* Server.Service;
  yield* server.registerProject(project);
  yield* server.registerNotebook({
    id: notebookId,
    project_id: project.id,
    name: "Sales",
    path: null,
    modified_at: null,
    operations: ["notebook.edit", "notebook.delete"],
  });
});

const auth = Layer.succeed(
  Protocol.HostToken,
  Protocol.HostToken.of({
    hostToken(next, { credential }) {
      if (Redacted.value(credential) === record.token) return next;
      return Effect.fail(new Problems.UnauthorizedProblem());
    },
  }),
);

// Each test gets a fresh database. Registration and HTTP requests share the same host.
const serverLayer = Server.layer.pipe(
  Layer.provideMerge([
    Server.Runtimes.layerUnavailable,
    SqliteClient.layer({ filename: ":memory:" }),
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
    HttpServer.layerServices,
    auth,
  ]),
);

class Transport extends Context.Service<
  Transport,
  {
    readonly requests: readonly Request[];
    readonly cursors: readonly (string | null)[];
    readonly responses: (Response | Error | "dropReply")[];
  }
>()("@marimo/test/Host/Transport") {}

// Use the host's HTTP routes unless a test supplies a response to simulate a
// dropped connection or a server that speaks a different protocol version.
const transportLayer = Layer.unwrap(
  Effect.gen(function* () {
    const routes = yield* HttpRouter.toHttpEffect(Server.routes);
    const handler = HttpEffect.toWebHandler(routes);
    const requests: Request[] = [];
    const responses: (Response | Error | "dropReply")[] = [];

    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);

      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (response === "dropReply") {
        const reply = await handler(request);
        const bytes = new Uint8Array(await reply.arrayBuffer());
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, bytes.length / 2));
            },
            pull(controller) {
              controller.error(new TypeError("Connection closed"));
            },
          }),
          reply,
        );
      }

      return response ?? handler(request);
    };

    return Layer.mergeAll(
      Layer.succeed(FetchHttpClient.Fetch, fetch),
      Layer.succeed(Transport, {
        requests,
        responses,
        get cursors() {
          return requests.map((request) =>
            request.headers.get("last-event-id"),
          );
        },
      }),
    );
  }),
);

const it = EffectTest.make(
  FetchHttpClient.layer.pipe(
    Layer.provideMerge(transportLayer),
    Layer.provideMerge(serverLayer),
  ),
);

it.effect("connect fails when the host rejects the token", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Host.connect({ ...record, token: "wrong" }),
    );
    expect(error).toBeInstanceOf(Host.ConnectionError);
    expect(error.cause).toMatchObject({ _tag: "UnauthorizedProblem" });
  }),
);

it.effect("subscribers share one request for the life of the scope", () =>
  Effect.gen(function* () {
    const server = yield* Server.Service;
    const http = yield* Transport;
    yield* registerNotebook;

    yield* Effect.gen(function* () {
      const host = yield* Host.connect(record);
      const updates = yield* Stream.toQueue(host.changes, { capacity: 1 });

      const initial = yield* Queue.take(updates);
      expect(initial.operations).toContain("notebook.create");
      expect(HashMap.has(initial.projects, project.id)).toBe(true);
      expect(HashMap.has(initial.notebooks, notebookId)).toBe(true);

      yield* server.unregisterProject(project.id);
      const current = yield* Queue.take(updates);
      expect(HashMap.has(current.projects, project.id)).toBe(false);
      expect(HashMap.has(current.notebooks, notebookId)).toBe(false);

      const replayed = yield* Stream.runHead(host.changes);
      expect(replayed).toEqual(Option.some(current));
      expect(http.requests).toHaveLength(1);
      expect(http.requests[0].redirect).toBe("error");
    }).pipe(Effect.scoped);

    expect(http.requests[0].signal.aborted).toBe(true);
  }),
);

it.effect("attachments share one stream until the last scope closes", () =>
  Effect.gen(function* () {
    yield* registerNotebook;
    const http = yield* Transport;

    const scope = yield* Effect.scope;
    const owner = yield* Scope.fork(scope);
    const host = yield* Scope.provide(Host.connect(record), owner);

    const first = yield* Scope.fork(scope);
    const second = yield* Scope.fork(scope);
    const notebooks = yield* Effect.all(
      [
        Scope.provide(host.attach(notebookId), first),
        Scope.provide(host.attach(notebookId), second),
      ],
      { concurrency: "unbounded" },
    );

    expect(notebooks[0]).toBe(notebooks[1]);
    expect(http.requests).toHaveLength(2);

    const stream = http.requests[1];
    expect(new URL(stream.url).searchParams.get("kinds")).toBe("cell,document");

    yield* Scope.close(first, Exit.void);
    expect(stream.signal.aborted).toBe(false);

    yield* Scope.close(second, Exit.void);
    expect(stream.signal.aborted).toBe(true);

    const next = yield* host.attach(notebookId);
    expect(next).not.toBe(notebooks[0]);

    yield* Scope.close(owner, Exit.void);
    expect(http.requests[2].signal.aborted).toBe(true);
  }),
);

it.effect("a failed attachment can be retried in the same scope", () =>
  Effect.gen(function* () {
    const host = yield* Host.connect(record);
    const error = yield* Effect.flip(host.attach(notebookId));
    expect(error.cause).toMatchObject({ _tag: "NotFoundProblem" });

    yield* registerNotebook;
    const notebook = yield* host.attach(notebookId);
    expect(notebook.id).toBe(notebookId);
  }),
);

const otherClient = HttpApiClient.make(Protocol.Api, {
  baseUrl: record.url,
  transformClient: HttpClient.mapRequest(
    HttpClientRequest.bearerToken(record.token),
  ),
});

it.effect(
  "a failed notebook stream is evicted while its first caller is still attached",
  () =>
    Effect.gen(function* () {
      yield* registerNotebook;
      const host = yield* Host.connect(record);
      const notebook = yield* host.attach(notebookId);

      const client = yield* otherClient;
      yield* client.Notebook.delete({
        params: { notebookId },
        headers: { idempotencyKey: "delete" },
      });

      // Reconnecting after deletion ends the original stream with a 404.
      yield* TestClock.adjust("1 second");
      const stopped = yield* Effect.flip(Stream.runDrain(notebook.changes));
      expect(stopped.cause).toMatchObject({ _tag: "NotFoundProblem" });

      const error = yield* Effect.flip(host.attach(notebookId));
      expect(error.cause).toMatchObject({ _tag: "NotFoundProblem" });
    }),
);

it.effect(
  "reattaching after a stream defect opens a fresh notebook stream",
  () =>
    Effect.gen(function* () {
      yield* registerNotebook;
      const host = yield* Host.connect(record);
      const http = yield* Transport;
      http.responses.push(
        eventStream({ event: "ready", id: "first", data: {} }),
        sseResponse(
          "event: effect/http-api/stream/failure\n" +
            'data: [{"_tag":"Die","defect":"replay failed"}]\n\n',
        ),
      );

      const first = yield* host.attach(notebookId);
      yield* TestClock.adjust("1 second");
      const exit = yield* Effect.exit(Stream.runDrain(first.changes));
      expect(Exit.findDefect(exit)).toEqual(Result.succeed("replay failed"));

      const next = yield* host.attach(notebookId);
      expect(next).not.toBe(first);
      expect(http.cursors).toEqual([null, null, "first", null]);
    }),
);

it.effect("notebook subscribers see complete edits from another client", () =>
  Effect.gen(function* () {
    yield* registerNotebook;
    const host = yield* Host.connect(record);
    const notebook = yield* host.attach(notebookId);
    const updates = yield* Stream.toQueue(notebook.changes, { capacity: 1 });

    const initial = yield* Queue.take(updates);
    expect(Option.getOrThrow(initial.document).order).toEqual([]);

    const otherHost = yield* Host.connect(record);
    const writer = yield* otherHost.attach(notebookId);
    const first = { id: S.CellId.make("a"), code: "42" };
    const second = { id: S.CellId.make("b"), code: "1" };
    const added = yield* writer.edit(
      [
        { kind: "create_cell", cell: first },
        { kind: "create_cell", cell: second },
      ],
      { idempotencyKey: "add" },
    );

    const current = yield* Queue.take(updates);
    expect(current.document).toEqual(Option.some(added.document));
    const cell = HashMap.getUnsafe(current.cells, first.id);
    expect(cell).toMatchObject(first);
    expect(HashMap.getUnsafe(current.cells, second.id)).toMatchObject(second);

    const deleted = yield* writer.edit(
      [{ kind: "delete_cell", id: cell.id, base_etag: cell.etag }],
      { idempotencyKey: "delete" },
    );

    const latest = yield* Queue.take(updates);
    expect(latest.document).toEqual(Option.some(deleted.document));
    expect(HashMap.has(latest.cells, first.id)).toBe(false);
    expect(HashMap.has(latest.cells, second.id)).toBe(true);

    const replayed = yield* Stream.runHead(notebook.changes);
    expect(replayed).toEqual(Option.some(latest));
  }),
);

it.effect("retrying with the same key recovers an interrupted reply", () =>
  Effect.gen(function* () {
    yield* registerNotebook;
    const host = yield* Host.connect(record);
    const notebook = yield* host.attach(notebookId);
    const http = yield* Transport;
    const id = S.CellId.make("a");
    const changes = [
      { kind: "create_cell", cell: { id, code: "42" } },
    ] as const;

    http.responses.push("dropReply");
    const interrupted = yield* Effect.flip(
      notebook.edit(changes, { idempotencyKey: "add" }),
    );
    expect(interrupted).toBeInstanceOf(Host.ConnectionError);

    // A fresh key proves the first request committed despite the lost reply.
    const duplicate = yield* Effect.flip(
      notebook.edit(changes, { idempotencyKey: "duplicate" }),
    );
    const replayed = yield* notebook.edit(changes, { idempotencyKey: "add" });
    expect(duplicate).toMatchObject({
      _tag: "PreconditionFailedProblem",
      index: 0,
      cell: { id, code: "42" },
      document: replayed.document,
    });

    const keys = http.requests
      .filter((request) => request.method === "POST")
      .map((request) => request.headers.get("idempotency-key"));
    expect(keys).toEqual(["add", "duplicate", "add"]);
  }),
);

it.effect("a stalled edit times out and releases the request", () =>
  Effect.gen(function* () {
    yield* registerNotebook;
    const host = yield* Host.connect(record);
    const notebook = yield* host.attach(notebookId);
    const http = yield* Transport;
    http.responses.push(
      new Response(new ReadableStream(), {
        headers: { "content-type": "application/json" },
      }),
    );

    const cell = { id: S.CellId.make("a"), code: "42" };
    const edit = notebook.edit([{ kind: "create_cell", cell }], {
      idempotencyKey: "add",
    });
    const pending = yield* Effect.forkScoped(Effect.flip(edit));
    yield* TestClock.adjust("46 seconds");

    const error = yield* Fiber.join(pending);
    expect(error).toMatchObject({
      _tag: "Host.ConnectionError",
      cause: { _tag: "TimeoutError" },
    });
    const attempts = http.requests.filter(
      (request) => request.method === "POST",
    );
    expect(attempts).toHaveLength(1);
    expect(attempts[0].signal.aborted).toBe(true);
  }),
);

function encodeEvent(
  event: Protocol.StreamEvent | NotebookProtocol.StreamEvent,
) {
  return Sse.encoder.write({
    _tag: "Event",
    event: event.event,
    id: event.id,
    data: JSON.stringify(event.data),
  });
}

function sseResponse(body: BodyInit) {
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function eventStream(
  ...events: (Protocol.StreamEvent | NotebookProtocol.StreamEvent)[]
) {
  return sseResponse(events.map(encodeEvent).join(""));
}

const hiddenCell = S.Cell.make({
  notebook_id: notebookId,
  id: S.CellId.make("a"),
  version: 1,
  name: "_",
  code: null,
  code_fingerprint: S.CodeFingerprint.make("hidden"),
  etag: S.Etag.make("cell"),
  config: {
    column: null,
    disabled: false,
    hide_code: false,
    expand_output: false,
  },
});

const originalDocument = S.Document.make({
  notebook_id: notebookId,
  version: 1,
  order: [hiddenCell.id],
  app_config: {},
  saved_etag: null,
  etag: S.Etag.make("v1"),
  order_etag: S.Etag.make("order"),
  app_config_etag: S.Etag.make("config"),
});

const emptyDocument = {
  ...originalDocument,
  version: 2,
  order: [],
  etag: S.Etag.make("v2"),
  order_etag: S.Etag.make("empty"),
};

it.effect("an edit can finish before its revision reaches subscribers", () =>
  Effect.gen(function* () {
    const host = yield* Host.connect(record);
    const http = yield* Transport;
    http.responses.push(
      eventStream(
        { event: "document", data: { document: originalDocument } },
        { event: "cell", data: { cell: hiddenCell } },
        { event: "ready", id: "first", data: {} },
      ),
      Response.json({
        document: emptyDocument,
        cells: { [hiddenCell.id]: null },
      }),
    );

    const notebook = yield* host.attach(notebookId);
    const deleted = yield* notebook.edit(
      [{ kind: "delete_cell", id: hiddenCell.id, base_etag: hiddenCell.etag }],
      { idempotencyKey: "delete" },
    );
    expect(deleted.document).toEqual(emptyDocument);

    const current = yield* Stream.runHead(notebook.changes);
    expect(Option.getOrThrow(current).document).toEqual(
      Option.some(originalDocument),
    );
  }),
);

it.effect(
  "a disconnect mid-edit keeps the last complete notebook visible",
  () =>
    Effect.gen(function* () {
      const host = yield* Host.connect(record);
      const http = yield* Transport;

      // The connection drops after the removal, before the closing document.
      http.responses.push(
        eventStream(
          { event: "document", data: { document: originalDocument } },
          { event: "cell", data: { cell: hiddenCell } },
          { event: "ready", id: "first", data: {} },
          { event: "cell.removed", id: "partial", data: { id: hiddenCell.id } },
        ),
        eventStream(
          {
            event: "document",
            id: "edited",
            data: { document: emptyDocument },
          },
          { event: "ready", id: "second", data: {} },
        ),
      );

      const notebook = yield* host.attach(notebookId);
      const updates = yield* Stream.toQueue(notebook.changes, { capacity: 1 });
      const initial = yield* Queue.take(updates);
      expect(initial.document).toEqual(Option.some(originalDocument));
      expect(HashMap.get(initial.cells, hiddenCell.id)).toEqual(
        Option.some(hiddenCell),
      );

      yield* TestClock.adjust("1 second");
      const current = yield* Queue.take(updates);
      expect(current.document).toEqual(Option.some(emptyDocument));
      expect(HashMap.isEmpty(current.cells)).toBe(true);
      expect(http.cursors).toEqual([null, null, "partial"]);
    }),
);

const catalogSnapshot =
  encodeEvent({ event: "project", data: { project } }) +
  encodeEvent({ event: "ready", id: "first", data: {} });

it.effect(
  "replay resumes from the last event but publishes only at ready",
  () =>
    Effect.gen(function* () {
      const http = yield* Transport;
      http.responses.push(
        sseResponse(catalogSnapshot),
        eventStream({
          event: "project.removed",
          id: "partial",
          data: { id: project.id },
        }),
        eventStream({ event: "ready", id: "second", data: {} }),
      );

      const host = yield* Host.connect(record);
      const updates = yield* Stream.toQueue(host.changes, { capacity: 1 });
      const initial = yield* Queue.take(updates);
      expect(HashMap.has(initial.projects, project.id)).toBe(true);

      yield* TestClock.adjust("1 second");
      const duringReplay = yield* Stream.runHead(host.changes);
      expect(duringReplay).toEqual(Option.some(initial));

      yield* TestClock.adjust("1 second");
      const current = yield* Queue.take(updates);
      expect(HashMap.isEmpty(current.projects)).toBe(true);
      expect(http.cursors).toEqual([null, "first", "partial"]);
    }),
);

it.effect(
  "reset clears the published catalog and discards an interrupted snapshot",
  () =>
    Effect.gen(function* () {
      const http = yield* Transport;
      http.responses.push(
        sseResponse(catalogSnapshot),
        eventStream(
          { event: "reset", data: {} },
          { event: "project", data: { project } },
        ),
        new TypeError("Connection refused"),
        eventStream(
          { event: "host", data: { host: { operations: ["new"] } } },
          { event: "ready", id: "second", data: {} },
        ),
      );

      const host = yield* Host.connect(record);
      const updates = yield* Stream.toQueue(host.changes, { capacity: 1 });
      yield* Queue.take(updates);

      yield* TestClock.adjust("1 second");
      const cleared = yield* Queue.take(updates);
      expect(HashMap.isEmpty(cleared.projects)).toBe(true);

      const replayed = yield* Stream.runHead(host.changes);
      expect(replayed).toEqual(Option.some(cleared));

      // The first attempt to replace the interrupted snapshot fails.
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      const current = yield* Queue.take(updates);
      expect(current.operations).toEqual(["new"]);
      expect(HashMap.isEmpty(current.projects)).toBe(true);
      expect(http.cursors).toEqual([null, "first", null, null]);
    }),
);

it.effect("the host can set the delay before a reconnect", () =>
  Effect.gen(function* () {
    const http = yield* Transport;
    http.responses.push(
      sseResponse(catalogSnapshot + "retry: 2000\n\n"),
      eventStream({ event: "ready", id: "second", data: {} }),
    );

    yield* Host.connect(record);
    yield* TestClock.adjust("1 second");
    expect(http.cursors).toEqual([null]);

    yield* TestClock.adjust("1 second");
    expect(http.cursors).toEqual([null, "first"]);
  }),
);

it.effect(
  "unknown events advance the cursor without changing the catalog",
  () =>
    Effect.gen(function* () {
      const http = yield* Transport;
      http.responses.push(
        sseResponse(
          catalogSnapshot +
            "event: future.kind\nid: newer\ndata: plain text\n\n",
        ),
        eventStream({ event: "ready", id: "newer", data: {} }),
      );

      const host = yield* Host.connect(record);
      yield* TestClock.adjust("1 second");

      const current = yield* Stream.runHead(host.changes).pipe(
        Effect.flatMap(Effect.fromOption),
      );
      expect(HashMap.has(current.projects, project.id)).toBe(true);
      expect(http.cursors).toEqual([null, "newer"]);
    }),
);

it.effect("an Effect stream failure reaches the caller during a snapshot", () =>
  Effect.gen(function* () {
    const http = yield* Transport;
    http.responses.push(
      sseResponse(
        "event: effect/http-api/stream/failure\n" +
          'data: [{"_tag":"Die","defect":"catalog failed"}]\n\n',
      ),
    );

    const exit = yield* Effect.exit(Host.connect(record));
    expect(Exit.findDefect(exit)).toEqual(Result.succeed("catalog failed"));
  }),
);

it.effect("malformed known events fail the connection", () =>
  Effect.gen(function* () {
    const http = yield* Transport;

    for (const frame of [
      "event: project\ndata: {}\n\n",
      "event: ready\ndata: {}\n\n",
      'event: ready\nid: first\ndata: {"extra":true}\n\n',
      'event: reset\ndata: {"extra":true}\n\n',
    ]) {
      http.responses.push(sseResponse(frame));

      const error = yield* Effect.flip(Host.connect(record));
      expect(error.cause).toMatchObject({ _tag: "SchemaError" });
    }
  }),
);

it.effect("an HTML response fails without reconnecting", () =>
  Effect.gen(function* () {
    const http = yield* Transport;
    http.responses.push(
      new Response("<html/>", { headers: { "content-type": "text/html" } }),
    );
    const error = yield* Effect.flip(Host.connect(record));
    expect(error.message).toContain("event stream");
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0].signal.aborted).toBe(true);
  }),
);

it.effect("a stalled error response times out and releases the request", () =>
  Effect.gen(function* () {
    const http = yield* Transport;
    http.responses.push(
      new Response(new ReadableStream(), {
        status: 401,
        headers: { "content-type": "application/problem+json" },
      }),
    );
    const connecting = yield* Effect.forkScoped(
      Effect.flip(Host.connect(record)),
    );
    yield* TestClock.adjust("46 seconds");
    const error = yield* Fiber.join(connecting);
    expect(error.cause).toMatchObject({ _tag: "TimeoutError" });
    expect(http.requests[0].signal.aborted).toBe(true);
  }),
);

it.effect(
  "an unfinished first snapshot cannot keep connect pending forever",
  () =>
    Effect.gen(function* () {
      const http = yield* Transport;
      http.responses.push(
        sseResponse(new ReadableStream()),
        sseResponse(new ReadableStream()),
      );
      const connecting = yield* Effect.forkScoped(
        Effect.flip(Host.connect(record)),
      );
      yield* TestClock.adjust("61 seconds");
      const error = yield* Fiber.join(connecting);
      expect(error.message).toContain("Timed out");
      expect(http.cursors).toEqual([null, null]);
      expect(http.requests.every((request) => request.signal.aborted)).toBe(
        true,
      );
    }),
);

it.effect("a heartbeat restarts the idle timeout", () =>
  Effect.gen(function* () {
    const http = yield* Transport;
    const body = new TextEncoderStream();
    const writer = body.writable.getWriter();
    yield* Effect.forkScoped(
      Effect.promise(() => writer.write(catalogSnapshot)),
    );
    http.responses.push(
      sseResponse(body.readable),
      sseResponse(catalogSnapshot),
    );
    yield* Host.connect(record);

    yield* TestClock.adjust("30 seconds");
    yield* Effect.promise(() => writer.write(": ping\n\n"));
    yield* TestClock.adjust("30 seconds");
    expect(http.cursors).toEqual([null]);

    // Reconnect 45 seconds after the ping, plus the one-second retry delay.
    yield* TestClock.adjust("16 seconds");
    expect(http.cursors).toEqual([null, "first"]);
  }),
);
