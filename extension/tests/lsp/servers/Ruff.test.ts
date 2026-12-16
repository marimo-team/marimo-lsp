import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schedule } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as vscode from "vscode";

import * as LanguageServers from "../../../src/binding/LanguageServers.ts";
import * as Host from "../../../src/binding/notebook/Host.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Environments from "../../../src/python/Environments.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const folder = VsCodeTest.Uri.file(NodePath.dirname(process.execPath));
const nested = VsCodeTest.Uri.joinPath(folder, "nested");
const paths = [
  "${workspaceFolder}/missing-ruff",
  NodePath.join("${workspaceFolder}", NodePath.basename(process.execPath)),
];
const code = VsCodeTest.layerWith(
  {
    extensionUris: new Map([
      ["charliermarsh.ruff", VsCodeTest.Uri.file("/ruff")],
    ]),
  },
  {
    workspace: {
      getConfiguration: (_section, scope) => {
        const values: Record<string, unknown> = {
          path: paths,
          configuration: "${workspaceFolder}/ruff.toml",
          "lint.ignore": scope === folder ? ["F821"] : ["F401"],
          showSyntaxErrors: false,
        };
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return Effect.succeed({
          get: (key: string) => values[key],
          has: (key: string) => key in values,
          inspect: (key: string) => ({
            key,
            globalValue: key === "lint.ignore" ? ["E501"] : undefined,
          }),
          async update() {},
        } as vscode.WorkspaceConfiguration);
      },
      getWorkspaceFolders: Effect.succeed([
        { uri: nested, name: "nested", index: 0 },
        { uri: folder, name: "project", index: 1 },
      ]),
    },
  },
);

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(
    Layer.provideMerge(Host.layerWithSessions),
    Layer.provideMerge([
      code,
      TestEnvironment.layer,
      Layer.mock(Environments.Service, {}),
    ]),
  ),
);

it.live(
  "restarts Ruff after a crash or manual restart and stops it with the last notebook",
  Effect.fn(function* () {
    const editor = yield* VsCodeTest.Service;
    const notebook = VsCodeTest.createTestNotebookDocument(
      "/project/example.py",
    );
    const second = VsCodeTest.createTestNotebookDocument("/project/second.py");

    const fs = yield* FileSystem.FileSystem;
    const events = yield* fs.makeTempFileScoped();
    const fixture = NodePath.resolve(
      import.meta.dirname,
      "../../fixtures/lsp-restart.cjs",
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const server = ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") {
        return Effect.die("Expected a single server process");
      }
      return spawner.spawn(
        ChildProcess.make(command.command, [fixture, events]),
      );
    });

    const uri = notebook.uri.toString();
    const until = (entry: string) =>
      fs.readFileString(events).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("25 millis"),
          until: (log) => log.endsWith(entry + "\n"),
        }),
      );
    yield* Effect.gen(function* () {
      const servers = yield* LanguageServers.Service;
      yield* editor.openNotebook(notebook);
      yield* until(`reopen ${uri}`);
      yield* servers.restart;
      yield* until(`reopen ${uri}`);
      yield* editor.openNotebook(second);
      yield* until(`reopen ${second.uri.toString()}`);
      yield* editor.closeNotebook(notebook);
      yield* until("close");
      yield* editor.closeNotebook(second);
      yield* until("exit");

      const reopened = VsCodeTest.createTestNotebookDocument(
        "/project/example.py",
      );
      yield* editor.openNotebook(reopened);
      yield* until(`reopen ${uri}`);
    }).pipe(
      Effect.provide(LanguageServers.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, server),
    );

    const lines = (yield* fs.readFileString(events)).trim().split("\n");
    const initialize = lines[0];
    expect(JSON.parse(initialize)).toMatchObject({
      rootUri: nested.toString(),
      workspaceFolders: [
        { name: "nested", uri: nested.toString() },
        { name: "project", uri: folder.toString() },
      ],
      capabilities: {
        notebookDocument: { synchronization: {} },
        workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
      },
      initializationOptions: {
        settings: [
          {
            workspace: nested.toString(),
            configuration: nested.fsPath + "/ruff.toml",
            lint: { ignore: ["F401"] },
          },
          {
            workspace: folder.toString(),
            configuration: folder.fsPath + "/ruff.toml",
            lint: { ignore: ["F821"] },
            showSyntaxErrors: false,
          },
        ],
        globalSettings: { lint: { ignore: ["E501"] } },
      },
    });
    expect(lines).toEqual([
      initialize,
      `open ${uri}`,
      initialize,
      `reopen ${uri}`,
      "close",
      "shutdown",
      "exit",
      initialize,
      `reopen ${uri}`,
      `reopen ${second.uri.toString()}`,
      "close",
      "close",
      "shutdown",
      "exit",
      initialize,
      `reopen ${uri}`,
      "close",
      "shutdown",
      "exit",
    ]);
  }),
  15_000,
);
