import * as NodeHttp from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as EffectVitest from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, Effect, FileSystem, Layer, Path, Schema, Sink, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Sse } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpServer } from "effect/http";
import { NetAddress } from "effect/net";
import * as Vitest from "vite-plus/test";

import * as Host from "../src/index.ts";

const it = EffectVitest.makeMethods(Vitest.it);
const expect = Vitest.expect;
const loopback = NodeHttpServer.layer(() => NodeHttp.createServer(), {
  host: "127.0.0.1",
  port: 0,
});

const localHost = (stateDir: string, server = loopback) =>
  Host.serveLocal({ name: "Local test", stateDir }).pipe(
    Layer.provideMerge(Host.layer),
    Layer.provide([
      server,
      Host.Runtimes.layerUnavailable,
      SqliteClient.layer({ filename: ":memory:" }),
      Digest.layerWebCrypto,
      SecureRandom.layerWebCrypto,
    ]),
  );

it.effect("rejects a wildcard address before installing any routes", () =>
  Effect.gen(function* () {
    const listener = Layer.mock(HttpServer.HttpServer, {
      address: NetAddress.inetAddressFromIpStringUnsafe("0.0.0.0", 3000),
    });
    const server = Layer.merge(listener, NodeHttpServer.layerHttpServices);
    const failure = yield* Effect.flip(Layer.build(localHost("unused", server)));
    expect(failure._tag).toBe("Host.DiscoveryError");
  }),
);

const live = it.live.skipIf(!["darwin", "linux"].includes(process.platform));
const clientLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" })),
);

/** Discovers the server using only the files a local client can read. */
const discover = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* fs.readDirectory(directory);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(/\.json$/);

  const file = path.join(directory, files[0]);
  expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
  expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
  const json = yield* fs.readFileString(file);
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schemas.HostRecord))(json);
});

live("publishes a private discovery record only while the server is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(stateDir, "hosts-v1");

    // Close the server while the temporary directory is still available for inspection.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(localHost(stateDir));
        const record = yield* discover(directory);
        expect(record.process.pid).toBe(process.pid);
        expect(record.name).toBe("Local test");
        expect(record.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/marimo\/v1$/);
      }),
    );
    expect(yield* fs.readDirectory(directory)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

live("a client can authenticate and observe new projects through the advertised URL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const client = yield* HttpClient.HttpClient;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const services = yield* Layer.build(localHost(stateDir));
    const host = Context.get(services, Host.Service);
    const record = yield* discover(path.join(stateDir, "hosts-v1"));

    const subscribe = (token: string) =>
      client.get(record.url + "/events", { headers: { authorization: "Bearer " + token } });
    const denied = yield* subscribe("wrong");
    expect(denied.status).toBe(401);
    yield* denied.text;
    const response = yield* subscribe(record.token);
    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();

    const events = response.stream.pipe(
      Stream.decodeText(),
      Stream.pipeThroughChannel(Sse.decodeDataSchema(Schema.Json)),
    );
    const [snapshot, updates] = yield* Stream.peel(
      events,
      Sink.takeUntil((frame) => frame.event === "ready"),
    );
    expect(snapshot.map((frame) => frame.event)).toEqual(["host", "project", "ready"]);

    yield* host.registerProject({
      id: Schemas.ProjectId.make("workspace"),
      name: "Workspace",
      root: null,
      message: null,
      status: "indexed",
      operations: [],
    });
    const next = yield* updates.pipe(Stream.take(1), Stream.runCollect);
    expect(next).toMatchObject([{ event: "project", data: { project: { name: "Workspace" } } }]);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, clientLayer])),
);

live("refuses to publish a token in a shared directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(stateDir, "hosts-v1");
    yield* fs.makeDirectory(directory);
    yield* fs.chmod(directory, 0o755);
    const problem = yield* Effect.flip(Layer.build(localHost(stateDir)));
    expect(problem._tag).toBe("Host.DiscoveryError");
    expect(yield* fs.readDirectory(directory)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
