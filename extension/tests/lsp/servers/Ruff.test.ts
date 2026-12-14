import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schedule } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Notebook from "../../../src/lsp/documents/Notebook.ts";
import * as Ruff from "../../../src/lsp/servers/Ruff.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const folder = VsCodeTest.Uri.file(NodePath.dirname(process.execPath));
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
      getConfiguration: () =>
        Effect.succeed({
          get: <T>(key: string, fallback?: T) =>
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            (key === "path" ? paths : fallback) as T,
          has: (key: string) => key === "path",
          inspect: () => undefined,
          async update() {},
        }),
      getWorkspaceFolders: Effect.succeed([
        { uri: folder, name: "project", index: 0 },
      ]),
    },
  },
);

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(Layer.provideMerge([code, TestEnvironment.layer])),
);

it.live(
  "reopens notebooks after a disconnect and closes them before shutting down Ruff",
  Effect.fn(function* () {
    const editor = yield* VsCodeTest.Service;
    const notebook = VsCodeTest.createTestNotebookDocument(
      "/project/example.py",
    );
    yield* editor.openNotebook(notebook);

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
    yield* fs.readFileString(events).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("25 millis"),
        until: (log) => log.includes("reopen "),
      }),
      Effect.provide(Ruff.layer.pipe(Layer.provide(Notebook.layer))),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, server),
    );

    const lines = (yield* fs.readFileString(events)).trim().split("\n");
    const initialize = lines[0];
    expect(JSON.parse(initialize)).toMatchObject({
      rootUri: folder.toString(),
      workspaceFolders: [{ name: "project", uri: folder.toString() }],
      capabilities: { notebookDocument: { synchronization: {} } },
    });
    expect(lines).toEqual([
      initialize,
      `open ${uri}`,
      initialize,
      `reopen ${uri}`,
      "close",
      "shutdown",
      "exit",
    ]);
  }),
  15_000,
);
