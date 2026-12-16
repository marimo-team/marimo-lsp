import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Deferred, Effect, Fiber, FileSystem, Layer } from "effect";
import { ChildProcess } from "effect/process";
import { TestClock } from "effect/testing";

import * as Connection from "../../../src/lsp/client/Connection.ts";
import * as Protocol from "../../../src/lsp/client/Protocol.ts";
import * as Configuration from "../../../src/lsp/client/workspace/Configuration.ts";
import * as WatchedFiles from "../../../src/lsp/client/workspace/WatchedFiles.ts";
import * as Lsp from "../../../src/lsp/Lsp.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(Layer.merge(NodeServices.layer, VsCodeTest.layer));
const serverPath = NodePath.resolve(
  import.meta.dirname,
  "../../fixtures/lsp-server.cjs",
);

it.live(
  "answers startup requests, propagates cancellation in both directions, and shuts down cleanly",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const code = yield* VsCodeTest.Service;
    const eventsPath = yield* fs.makeTempFileScoped();

    const connectionLayer = Connection.layer({
      initialize: { processId: process.pid, rootUri: null },
      features: [Configuration, WatchedFiles],
    }).pipe(
      Layer.provide(WatchedFiles.layer),
      Layer.provide(
        Configuration.layer((item) => {
          if (item.section === "broken") {
            return Effect.die(new Error("private details"));
          }
          return Effect.succeed(
            item.section === "ty" ? (item.scopeUri ?? "global") : undefined,
          );
        }),
      ),
      Layer.provide(
        Protocol.layer(
          ChildProcess.make(process.execPath, [serverPath, eventsPath]),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const connection = yield* Connection.Service;
      expect((yield* code.snapshot).watchedPatterns).toEqual([
        "**/pyproject.toml",
        "**/*.pyc",
      ]);
      const prompted = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      yield* connection.onRequest("window/showMessageRequest", () =>
        Deferred.succeed(prompted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      );
      const params = {
        textDocument: { uri: "file:///example.py" },
        position: { line: 0, character: 0 },
      };
      const pendingHover = yield* connection
        .request("textDocument/hover", params)
        .pipe(Effect.forkScoped);

      yield* Deferred.await(prompted);
      // A second request can fail while the first is still in flight.
      const error = yield* connection
        .request("textDocument/definition", params)
        .pipe(Effect.flip);
      expect(error.code).toBe(Lsp.ErrorCodes.MethodNotFound);
      yield* Fiber.interrupt(pendingHover);
      yield* Deferred.await(interrupted);
    }).pipe(Effect.provide(connectionLayer));

    expect((yield* code.snapshot).watchedPatterns).toEqual([]);
    expect(JSON.parse(yield* fs.readFileString(eventsPath))).toEqual([
      {
        initialize: {
          workspace: {
            configuration: true,
            didChangeWatchedFiles: { dynamicRegistration: true },
          },
        },
      },
      { settings: ["file:///project", null, "global"] },
      expect.objectContaining({ code: Lsp.ErrorCodes.InvalidParams }),
      { code: Lsp.ErrorCodes.InternalError, message: "Request handler failed" },
      "initialized",
      { cancel: Lsp.ErrorCodes.RequestCancelled },
      "shutdown",
      "exit",
    ]);
  }),
);

it.live(
  "rejects a null initialize result as a protocol error",
  Effect.fn(function* () {
    const connection = Connection.layer({
      initialize: {
        processId: process.pid,
        rootUri: null,
        initializationOptions: "invalidResult",
      },
    }).pipe(
      Layer.provide(
        Protocol.layer(ChildProcess.make(process.execPath, [serverPath])),
      ),
    );
    const error = yield* Layer.build(connection).pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "Protocol.MessageError",
      method: "initialize",
      code: Lsp.ErrorCodes.MessageReadError,
    });
  }),
);

it.effect(
  "times out when a running server never answers initialize",
  Effect.fn(
    function* () {
      const connection = Connection.layer({
        initialize: { processId: process.pid, rootUri: null },
      });
      const attempt = yield* Layer.build(connection).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(attempt))._tag).toBe("TimeoutError");
    },
    Effect.provide(
      Protocol.layer(
        ChildProcess.make(process.execPath, ["-e", "process.stdin.resume()"]),
      ),
    ),
  ),
);

it.live(
  "fails initialization if the server exits without replying",
  Effect.fn(function* () {
    const connectionLayer = Connection.layer({
      initialize: { processId: process.pid, rootUri: null },
    }).pipe(
      Layer.provide(
        Protocol.layer(
          ChildProcess.make(process.execPath, ["-e", "process.exit(1)"]),
        ),
      ),
    );
    const error = yield* Layer.build(connectionLayer).pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "Protocol.MessageError",
      method: "initialize",
      code: Lsp.ErrorCodes.PendingResponseRejected,
    });
  }),
  15_000,
);
