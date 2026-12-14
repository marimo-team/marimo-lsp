/**
 * Exercises the host client against a real marimo app in the repository's Python environment.
 *
 * @module
 */
import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import { Effect, FileSystem, Option, Result, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { MINIMUM_MARIMO_KERNEL_VERSION } from "../../src/constants.ts";
import * as Launcher from "../../src/host/Launcher.ts";
import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import * as HostProcess from "../fake/HostProcess.ts";
import * as VsCodeTest from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";
import * as TestEnvironment from "../lib/TestEnvironment.ts";

const it = EffectTest.make(TestEnvironment.dependencies);
const startTestHost = (notebookPath: string) =>
  Launcher.start({
    notebookPath,
    pythonExecutable: TestEnvironment.pythonExecutable,
  });

it.live(
  "accepts an edit while the notebook stream is open and closes with its scope",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const notebookPath = NodePath.join(directory, "sample notebook.py");
    yield* fs.copyFile(
      NodePath.join(
        TestEnvironment.extensionDir,
        "tests/fixtures/notebooks/canonical.txt",
      ),
      notebookPath,
    );

    const closedClient = yield* Effect.scoped(
      Effect.gen(function* () {
        const { client, params } = yield* startTestHost(notebookPath);
        const events = yield* client.events({
          params,
          query: { kinds: "cell,document" },
          headers: {},
        });
        const reply = yield* client.edit({
          params,
          headers: { idempotencyKey: crypto.randomUUID() },
          payload: { changes: [] },
        });
        const snapshot = yield* events.pipe(
          Stream.takeWhile((event) => event.event !== "ready"),
          Stream.runCollect,
        );
        const cells = snapshot.flatMap((event) =>
          event.event === "cell" ? [event.data.cell] : [],
        );
        const document = snapshot.find((event) => event.event === "document")
          ?.data.document;
        expect(document?.saved_etag).toBeNull();
        expect(document?.order).toHaveLength(1);
        expect(cells).toMatchObject([{ id: document?.order[0], code: "" }]);

        expect(reply.document).toEqual(document);
        return { client, params };
      }),
    );

    const error = yield* Effect.flip(
      closedClient.client.events({
        params: closedClient.params,
        query: { kinds: "document" },
        headers: {},
      }),
    );
    expect(error._tag).toBe("HttpClientError");
  }),
  30_000,
);

it.live(
  "imports a notebook-local module and streams a code-mode edit without saving",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const notebookPath = NodePath.join(directory, "notebook.py");
    const source = "import marimo\napp = marimo.App()\n";
    yield* fs.writeFileString(notebookPath, source);
    // Both the host and the notebook have a module named child.
    yield* fs.writeFileString(
      NodePath.join(directory, "child.py"),
      "CELL = 'edited = 73'\n",
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const { client, params } = yield* startTestHost(notebookPath);
        yield* client.start({
          params,
          headers: { idempotencyKey: crypto.randomUUID() },
          payload: {},
        });
        const runtimes = yield* client.events({
          params,
          headers: {},
          query: { kinds: "runtime" },
        });
        const runtimeState = yield* runtimes.pipe(
          Stream.filterMap((event) =>
            event.event === "runtime" &&
            event.data.runtime.state.status !== "starting"
              ? Result.succeed(event.data.runtime.state)
              : Result.failVoid,
          ),
          Stream.runHead,
        );
        expect(Option.getOrThrow(runtimeState).status).toBe("ready");

        const events = yield* client.events({
          params,
          headers: {},
          query: { kinds: "cell,run" },
        });
        const run = yield* client.execute({
          params,
          headers: { idempotencyKey: crypto.randomUUID() },
          payload: {
            code: [
              "import marimo._code_mode as cm",
              "from child import CELL",
              "async with cm.get_context() as ctx:",
              "    ctx.create_cell(CELL)",
            ].join("\n"),
          },
        });
        const cellSources = yield* events.pipe(
          Stream.takeUntil(
            (event) =>
              event.event === "run" &&
              event.data.run.id === run.id &&
              event.data.run.state.status === "completed",
          ),
          Stream.filterMap((event) =>
            event.event === "cell"
              ? Result.succeed(event.data.cell.code)
              : Result.failVoid,
          ),
          Stream.runCollect,
        );
        expect(cellSources).toContain("edited = 73");
      }),
    );
    expect(yield* fs.readFileString(notebookPath)).toBe(source);
  }),
  60_000,
);

it.live(
  "identifies the selected environment when marimo is missing",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const venv = NodePath.join(directory, "empty venv");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(
        "uv",
        ["venv", "--python", TestEnvironment.pythonExecutable, venv],
        {
          extendEnv: true,
        },
      ),
    );
    expect(exitCode).toBe(0);
    const interpreter = NodePath.join(
      venv,
      process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
    const error = yield* Effect.flip(
      Launcher.start({
        pythonExecutable: interpreter,
        notebookPath: NodePath.join(directory, "notebook.py"),
      }),
    );
    expect(error.message).toContain("marimo is not installed");
    expect(error.message).toContain(interpreter);
  }),
);

it.live(
  "reports an incompatible marimo version before importing the host",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const host = NodePath.join(directory, "resources", "host");
    yield* fs.makeDirectory(host, { recursive: true });
    yield* fs.copyFile(
      NodePath.join(
        TestEnvironment.extensionDir,
        "resources",
        "host",
        "__main__.py",
      ),
      NodePath.join(host, "__main__.py"),
    );
    const minimum = MINIMUM_MARIMO_KERNEL_VERSION.value;
    const installed = `${minimum}rc1`;
    yield* fs.writeFileString(
      NodePath.join(host, "marimo.py"),
      `__version__ = "${installed}"\n`,
    );
    const error = yield* startTestHost(
      NodePath.join(directory, "notebook.py"),
    ).pipe(
      Effect.provideService(ExtensionContext.Service, {
        ...ExtensionContextTest.make(),
        extensionUri: VsCodeTest.Uri.file(directory),
      }),
      Effect.flip,
    );
    expect(error.message).toContain(`marimo ${installed} is installed`);
    expect(error.message).toContain(TestEnvironment.pythonExecutable);
    expect(error.message).toContain(`Install marimo ${minimum} or later`);
  }),
);

it.live(
  "fails startup if the interpreter exits before reporting the listener",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const host = NodePath.join(directory, "resources", "host");
    yield* fs.makeDirectory(host, { recursive: true });
    yield* fs.writeFileString(NodePath.join(host, "__main__.py"), "pass\n");
    const error = yield* Launcher.start({
      pythonExecutable: TestEnvironment.pythonExecutable,
      notebookPath: NodePath.join(directory, "notebook.py"),
    }).pipe(
      Effect.provideService(ExtensionContext.Service, {
        ...ExtensionContextTest.make(),
        extensionUri: VsCodeTest.Uri.file(directory),
      }),
      Effect.flip,
    );
    expect(error._tag).toBe("Launcher.StartError");
    expect(error.message).toBe("The child did not report its HTTP listener");
  }),
  5_000,
);

EffectTest.make(HostProcess.layer).effect(
  "advances past marimo 0.26.0 output removals when an execution is replaced",
  Effect.fn(function* () {
    const { client, params } = yield* startTestHost("/legacy.py").pipe(
      Effect.provideService(
        FetchHttpClient.Fetch,
        async () =>
          new Response(
            [
              'id: first\nevent: output.removed\ndata: {"id":"output"}\n\n',
              'id: second\nevent: execution.removed\ndata: {"id":"execution"}\n\n',
            ].join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
      ),
    );
    const events = yield* client.events({
      params,
      headers: {},
      query: { kinds: "output,execution" },
    });
    expect(yield* Stream.runCollect(events)).toMatchObject([
      { event: "output.removed", id: "first" },
      { event: "execution.removed", id: "second", data: { id: "execution" } },
    ]);
  }),
);
