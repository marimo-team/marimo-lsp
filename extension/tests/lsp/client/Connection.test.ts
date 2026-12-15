import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Deferred, Effect, Fiber, FileSystem, Layer } from "effect";
import { ChildProcess } from "effect/process";
import * as Lsp from "vscode-languageserver-protocol";

import * as Connection from "../../../src/lsp/client/Connection.ts";
import * as Protocol from "../../../src/lsp/client/Protocol.ts";
import * as Configuration from "../../../src/lsp/client/workspace/Configuration.ts";
import * as WatchedFiles from "../../../src/lsp/client/workspace/WatchedFiles.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(Layer.merge(NodeServices.layer, VsCodeTest.layer));

it.live(
  "answers startup requests, propagates cancellation in both directions, and shuts down cleanly",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const code = yield* VsCodeTest.Service;
    const eventsPath = yield* fs.makeTempFileScoped();
    const serverPath = NodePath.resolve(
      import.meta.dirname,
      "../../fixtures/lsp-server.cjs",
    );

    const connectionLayer = Connection.layer({
      initialize: { processId: process.pid, rootUri: null },
      features: [Configuration, WatchedFiles],
    }).pipe(
      Layer.provide(WatchedFiles.layer),
      Layer.provide(
        Configuration.layer((item) =>
          Effect.succeed(
            item.section === "ty" ? (item.scopeUri ?? "global") : undefined,
          ),
        ),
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
      yield* connection.onRequest(Lsp.ShowMessageRequest.type, () =>
        Deferred.succeed(prompted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      );
      const pendingHover = yield* connection
        .request(Lsp.HoverRequest.type, {
          textDocument: { uri: "file:///example.py" },
          position: { line: 0, character: 0 },
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(prompted);
      // A second request can fail while the first is still in flight.
      const error = yield* connection
        .request(Lsp.DefinitionRequest.type, {
          textDocument: { uri: "file:///example.py" },
          position: { line: 0, character: 0 },
        })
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
      "initialized",
      { cancel: Lsp.LSPErrorCodes.RequestCancelled },
      "shutdown",
      "exit",
    ]);
  }),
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
      method: Lsp.InitializeRequest.method,
      code: Lsp.ErrorCodes.PendingResponseRejected,
    });
  }),
  15_000,
);
