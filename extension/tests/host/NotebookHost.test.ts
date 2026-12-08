/** Exercise the host client against a real marimo app in the repository's Python environment. */
import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Result, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as NotebookHost from "../../src/host/NotebookHost.ts";
import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import { Uri } from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const extensionDir = NodePath.resolve(import.meta.dirname, "../..");
const pythonExecutable = NodePath.join(
  extensionDir,
  "..",
  ".venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
);
const it = EffectTest.make(
  Layer.mergeAll(
    FetchHttpClient.layer,
    NodeServices.layer,
    Layer.succeed(ExtensionContext.Service, {
      ...ExtensionContextTest.make(),
      extensionUri: Uri.file(extensionDir),
    }),
  ),
);

const startTestHost = Effect.fnUntraced(function* (notebookPath: string) {
  const directory = NodePath.dirname(notebookPath);
  // Keep marimo's recent files and write locks inside the test directory.
  const client = yield* NotebookHost.start({
    pythonExecutable,
    notebookPath,
  }).pipe(
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        spawner.spawn(
          ChildProcess.setEnv(command, {
            XDG_STATE_HOME: directory,
            XDG_CONFIG_HOME: directory,
            XDG_CACHE_HOME: directory,
            ...(process.platform === "win32" ? { USERPROFILE: directory } : {}),
          }),
        ),
      ),
    ),
  );
  const catalog = yield* client.Host.events({
    query: { kinds: "notebook" },
    headers: {},
  });
  const notebook = yield* catalog.pipe(
    Stream.filterMap((event) =>
      event.event === "notebook"
        ? Result.succeed(event.data.notebook)
        : Result.failVoid,
    ),
    Stream.runHead,
  );
  return { client, params: { notebookId: Option.getOrThrow(notebook).id } };
});

it.live(
  "accepts an edit while the notebook stream is open and closes with its scope",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const notebookPath = NodePath.join(directory, "sample notebook.py");
    yield* fs.copyFile(
      NodePath.join(extensionDir, "tests/fixtures/notebooks/canonical.txt"),
      notebookPath,
    );

    const closedClient = yield* Effect.scoped(
      Effect.gen(function* () {
        const { client, params } = yield* startTestHost(notebookPath);
        const events = yield* client.Notebook.events({
          params,
          query: { kinds: "cell,document" },
          headers: {},
        });
        const reply = yield* client.Notebook.edit({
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
        expect(document?.order).toEqual(["Hbol", "MJUe", "vblA"]);
        expect(cells.find((cell) => cell.id === "Hbol")).toMatchObject({
          name: "imports",
          code: "import marimo as mo",
          config: { hide_code: true },
        });

        expect(reply.document).toEqual(document);
        return client;
      }),
    );

    const error = yield* Effect.flip(
      closedClient.Host.events({ query: {}, headers: {} }),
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
        yield* client.Notebook.start({
          params,
          headers: { idempotencyKey: crypto.randomUUID() },
          payload: {},
        });
        const runtimes = yield* client.Notebook.events({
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

        const events = yield* client.Notebook.events({
          params,
          headers: {},
          query: { kinds: "cell,run" },
        });
        const run = yield* client.Notebook.execute({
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
  "fails startup if the interpreter exits before reporting the listener",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const host = NodePath.join(directory, "resources", "host");
    yield* fs.makeDirectory(host, { recursive: true });
    yield* fs.writeFileString(NodePath.join(host, "__main__.py"), "pass\n");
    const error = yield* NotebookHost.start({
      pythonExecutable,
      notebookPath: NodePath.join(directory, "notebook.py"),
    }).pipe(
      Effect.provideService(ExtensionContext.Service, {
        ...ExtensionContextTest.make(),
        extensionUri: Uri.file(directory),
      }),
      Effect.flip,
    );
    expect(error._tag).toBe("NotebookHost.StartError");
  }),
  5_000,
);
