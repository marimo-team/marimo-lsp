import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect } from "@effect/vitest";
import * as Server from "@marimo-team/host";
import * as Protocol from "@marimo-team/host-protocol/Host";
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
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpEffect,
  HttpRouter,
  HttpServer,
} from "effect/http";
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
    operations: ["notebook.edit"],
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
    readonly responses: (Response | Error)[];
  }
>()("@marimo/test/Host/Transport") {}

// Use the host's HTTP routes unless a test supplies a response to simulate a
// dropped connection or a server that speaks a different protocol version.
const transportLayer = Layer.unwrap(
  Effect.gen(function* () {
    const routes = yield* HttpRouter.toHttpEffect(Server.routes);
    const handler = HttpEffect.toWebHandler(routes);
    const requests: Request[] = [];
    const responses: (Response | Error)[] = [];

    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const response = responses.shift();
      if (response instanceof Error) throw response;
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
      expect(yield* Stream.runHead(host.changes)).toEqual(Option.some(current));
      expect(http.requests).toHaveLength(1);
      expect(http.requests[0].redirect).toBe("error");
    }).pipe(Effect.scoped);
    expect(http.requests[0].signal.aborted).toBe(true);
  }),
);

function encodeEvent(event: Protocol.StreamEvent) {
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

function eventStream(...events: Protocol.StreamEvent[]) {
  return sseResponse(events.map(encodeEvent).join(""));
}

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
      expect(yield* Stream.runHead(host.changes)).toEqual(Option.some(initial));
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
      expect(yield* Stream.runHead(host.changes)).toEqual(Option.some(cleared));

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
