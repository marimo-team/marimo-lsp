import * as NodePath from "node:path";
import { pathToFileURL } from "node:url";

import { expect } from "@effect/vitest";
import { Effect, FileSystem, Layer, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Lsp from "vscode-languageserver-protocol";

import * as Connection from "../../../../src/lsp/client/Connection.ts";
import * as Protocol from "../../../../src/lsp/client/Protocol.ts";
import * as Configuration from "../../../../src/lsp/client/workspace/Configuration.ts";
import * as EffectTest from "../../../lib/EffectTest.ts";
import * as TestEnvironment from "../../../lib/TestEnvironment.ts";

const it = EffectTest.make(TestEnvironment.dependencies);

it.live(
  "applies workspace settings to the first diagnostics from ty",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const rootUri = pathToFileURL(root).href;
    const tyExecutable = NodePath.join(
      NodePath.dirname(TestEnvironment.pythonExecutable),
      process.platform === "win32" ? "ty.exe" : "ty",
    );
    const settings = Configuration.layer((item) => {
      if (item.section !== "ty" || item.scopeUri !== rootUri) {
        return Effect.succeed(null);
      }
      return Effect.succeed({
        configuration: { rules: { "unresolved-reference": "ignore" } },
      });
    });
    const ty = Connection.layer({
      initialize: {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: "test" }],
      },
      features: [Configuration],
    }).pipe(
      Layer.provide(settings),
      Layer.provide(
        Protocol.layer(
          ChildProcess.make(tyExecutable, ["server"], { cwd: root }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const connection = yield* Connection.Service;
      const reports = yield* connection.subscribe(
        Lsp.PublishDiagnosticsNotification.type,
      );
      const uri = pathToFileURL(NodePath.join(root, "example.py")).href;
      yield* connection.notify(Lsp.DidOpenTextDocumentNotification.type, {
        textDocument: {
          uri,
          languageId: "python",
          version: 1,
          text: 'x: int = "a"\ny = missing',
        },
      });

      // Only the assignment should be reported. The workspace ignores `missing`.
      const report = yield* reports.pipe(
        Stream.filter((report) => report.uri === uri),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      expect(report.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
        "invalid-assignment",
      ]);
    }).pipe(Effect.provide(ty));
  }),
);
