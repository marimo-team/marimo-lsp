import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Schedule, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as vscode from "vscode";

import * as Host from "../../../src/binding/notebook/Host.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Notebook from "../../../src/lsp/documents/Notebook.ts";
import * as Ty from "../../../src/lsp/servers/Ty.ts";
import * as Environments from "../../../src/python/Environments.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const code = VsCodeTest.layerWith(
  {},
  {
    workspace: {
      getConfiguration: () =>
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        Effect.succeed({
          get: (key: string) =>
            key === "interpreter"
              ? TestEnvironment.pythonExecutable
              : undefined,
          has: (key: string) => key === "interpreter",
          inspect: () => undefined,
          async update() {},
        } as vscode.WorkspaceConfiguration),
    },
  },
);

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(
    Layer.provideMerge(Host.layerWithSessions),
    Layer.provideMerge([
      code,
      TestEnvironment.layer,
      Layer.mock(Environments.Service, {
        selection: () =>
          Stream.succeed({
            project: Option.none(),
            environment: Option.none(),
          }),
      }),
    ]),
  ),
);

it.live(
  "starts ty when installed and stops it on disable or last notebook close",
  Effect.fn(function* () {
    const editor = yield* VsCodeTest.Service;
    const fs = yield* FileSystem.FileSystem;
    const events = yield* fs.makeTempFileScoped();
    // Skip the fixture's initial disconnect.
    yield* fs.writeFileString(events, "\n");
    const fixture = NodePath.resolve(
      import.meta.dirname,
      "../../fixtures/lsp-restart.cjs",
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const launches: unknown[] = [];
    const server = ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand")
        return Effect.die("Expected one server");
      launches.push([command.command, command.options.cwd]);
      return spawner.spawn(
        ChildProcess.make(process.execPath, [fixture, events]),
      );
    });
    yield* Layer.build(
      Ty.layer.pipe(Layer.provide(Notebook.layerForTypeCheckers)),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, server),
    );

    const first = VsCodeTest.createTestNotebookDocument("/project/first.py");
    const second = VsCodeTest.createTestNotebookDocument("/project/second.py");
    const until = (entry: string) =>
      fs.readFileString(events).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("25 millis"),
          until: (log) => log.includes(entry),
        }),
      );

    yield* editor.openNotebook(first);
    const ty = VsCodeTest.Uri.file("/ty");
    yield* editor.setExtensionUris(new Map([["astral-sh.ty", ty]]));
    yield* until(`reopen ${first.uri.toString()}`);
    yield* editor.setExtensionUris(
      new Map([
        ["astral-sh.ty", ty],
        ["other.extension", ty],
      ]),
    );
    yield* editor.openNotebook(second);
    yield* until(`reopen ${second.uri.toString()}`);
    yield* editor.closeNotebook(first);
    yield* until("close");
    yield* editor.setExtensionUris(new Map());
    const log = yield* until("exit\n");
    const root = VsCodeTest.Uri.file("/project");
    expect(JSON.parse(log.trim().split("\n")[0])).toMatchObject({
      rootUri: root.toString(),
      workspaceFolders: [{ name: "project", uri: root.toString() }],
    });
    yield* fs.writeFileString(events, "\n");
    yield* editor.setExtensionUris(new Map([["astral-sh.ty", ty]]));
    yield* until(`reopen ${second.uri.toString()}`);
    yield* editor.closeNotebook(second);
    yield* until("exit\n");
    const expected = [
      NodePath.join(
        NodePath.dirname(TestEnvironment.pythonExecutable),
        process.platform === "win32" ? "ty.exe" : "ty",
      ),
      root.fsPath,
    ];
    expect(launches).toEqual([expected, expected]);
  }),
  15_000,
);
