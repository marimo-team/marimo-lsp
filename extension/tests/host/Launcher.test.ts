/**
 * Exercises the host client against a real marimo app in the repository's Python environment.
 *
 * @module
 */
import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import {
  Effect,
  Exit,
  FileSystem,
  Scope,
  Option,
  Result,
  Stream,
} from "effect";

import * as Launcher from "../../src/host/Launcher.ts";
import * as ExtensionContext from "../../src/platform/ExtensionContext.ts";
import * as ExtensionContextTest from "../fake/ExtensionContext.ts";
import { Uri } from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";
import { extensionDir, pythonExecutable, layer } from "../lib/hostLayer.ts";

const it = EffectTest.make(layer);
const startTestHost = Effect.fnUntraced(function* (notebookPath: string) {
  const { client } = yield* Launcher.start({ pythonExecutable, notebookPath });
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
        expect(document?.saved_etag).toBeNull();
        expect(document?.order).toHaveLength(1);
        expect(cells).toMatchObject([{ id: document?.order[0], code: "" }]);

        expect(reply.document).toEqual(document);
        return client;
      }),
    );

    const error = yield* Effect.flip(
      closedClient.Host.events({ query: { kinds: "notebook" }, headers: {} }),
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
    const error = yield* Launcher.start({
      pythonExecutable,
      notebookPath: NodePath.join(directory, "notebook.py"),
    }).pipe(
      Effect.provideService(ExtensionContext.Service, {
        ...ExtensionContextTest.make(),
        extensionUri: Uri.file(directory),
      }),
      Effect.flip,
    );
    expect(error._tag).toBe("Launcher.StartError");
  }),
  5_000,
);

it.live(
  "elects one host for simultaneous starts and keeps it until the last client leaves",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = NodePath.join(
      yield* fs.makeTempDirectoryScoped(),
      "shared.py",
    );
    yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");
    const parent = yield* Effect.scope;
    const clients = yield* Effect.forEach(
      [0, 1, 2, 3],
      () =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(parent);
          const host = yield* startTestHost(path).pipe(Scope.provide(scope));
          return { scope, ...host };
        }),
      { concurrency: "unbounded" },
    );
    expect(new Set(clients.map(({ params }) => params.notebookId)).size).toBe(
      1,
    );
    const [first, ...others] = clients;
    const runtime = yield* first.client.Notebook.start({
      params: first.params,
      headers: { idempotencyKey: crypto.randomUUID() },
      payload: {},
    });
    yield* Scope.close(first.scope, Exit.void);
    for (const { client, params, scope } of others) {
      const events = yield* client.Notebook.events({
        params,
        headers: {},
        query: { kinds: "runtime" },
      });
      const seen = yield* events.pipe(
        Stream.filter((e) => e.event === "runtime"),
        Stream.runHead,
      );
      expect(Option.getOrThrow(seen).data.runtime.id).toBe(runtime.body.id);
      yield* Scope.close(scope, Exit.void);
    }
    const reopened = yield* startTestHost(path);
    // The fresh host has no runtime or executions from the previous session.
    const events = yield* reopened.client.Notebook.events({
      params: reopened.params,
      headers: {},
      query: { kinds: "runtime,execution" },
    });
    expect(
      yield* events.pipe(
        Stream.takeWhile((e) => e.event !== "ready"),
        Stream.filter(
          (e) => e.event === "runtime" && e.data.runtime.id === runtime.body.id,
        ),
        Stream.runCollect,
      ),
    ).toHaveLength(0);
  }),
  30_000,
);
