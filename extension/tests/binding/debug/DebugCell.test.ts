import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Stream,
} from "effect";

import * as DebugCell from "../../../src/binding/debug/DebugCell.ts";
import * as Controllers from "../../../src/binding/notebook/Controllers.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import { LanguageId, NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as Debug from "../../../src/platform/Debug.ts";
import * as PythonExtension from "../../../src/python/PythonExtension.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

interface Attachment {
  readonly ready: Deferred.Deferred<void, Debug.Error>;
  readonly detached: Deferred.Deferred<void>;
}

class Adapter extends Context.Service<
  Adapter,
  { readonly next: Effect.Effect<Attachment> }
>()("test/Adapter") {}

// Use a real host and stop at the point where VS Code would configure breakpoints.
const debuggerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      NodePath.join(dir, "debugpy.py"),
      "def configure(**kwargs): pass\ndef listen(address): return ('127.0.0.1', 12345)\n",
    );

    const sessions = yield* Queue.unbounded<Attachment>();
    return Layer.mergeAll(
      Layer.succeed(Adapter, { next: Queue.take(sessions) }),
      Layer.succeed(Debug.Service, {
        attach: () =>
          Effect.gen(function* () {
            const detached = yield* Deferred.make<void>();
            const ready = yield* Deferred.make<void, Debug.Error>();
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(detached, undefined),
            );
            yield* Queue.offer(sessions, { ready, detached });
            yield* Deferred.await(ready);
            return { closed: Effect.never, isActive: () => true };
          }),
      }),
      Layer.succeed(PythonExtension.Service, {
        knownEnvironments: Effect.succeed([
          {
            id: "test",
            path: TestEnvironment.pythonExecutable,
            environment: undefined,
            version: undefined,
            tools: [],
            executable: {
              uri: VsCodeTest.Uri.file(TestEnvironment.pythonExecutable),
              bitness: undefined,
              sysPrefix: undefined,
            },
          },
        ]),
        subscribeEnvironmentChanges: Effect.succeed(Stream.never),
        observeActiveEnvironment: () => Stream.never,
        resolveEnvironment: () => Effect.succeed(Option.none()),
        debuggerPackagePath: Effect.succeed(NodePath.join(dir, "debugpy")),
      }),
    );
  }),
);

const it = EffectTest.make(
  Controllers.layer.pipe(
    Layer.provideMerge(OpenNotebooks.layer),
    Layer.provideMerge(debuggerLayer),
    Layer.provideMerge([TestEnvironment.layer, VsCodeTest.layer]),
  ),
);

const openNotebook = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = NodePath.join(yield* fs.makeTempDirectoryScoped(), "debug.py");
  yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");
  const notebook = new VsCodeTest.NotebookDocument(
    NOTEBOOK_TYPE,
    VsCodeTest.Uri.file(path),
    new VsCodeTest.NotebookData([
      new VsCodeTest.NotebookCellData(2, "42", LanguageId.Python),
    ]),
  );

  const code = yield* VsCodeTest.Service;
  yield* code.openNotebook(notebook);
  const [controller] = yield* code.controllers;
  controller.select(notebook, true);
  const controllers = yield* Controllers.Service;
  yield* controllers.resolveSelection(notebook).pipe(Effect.eventually);
  return notebook;
});

it.live(
  "reports the Python exception when debugpy fails to load",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const python = yield* PythonExtension.Service;
    const packagePath = yield* python.debuggerPackagePath;
    yield* fs.writeFileString(
      `${packagePath}.py`,
      'raise ImportError("unsupported Python version")',
    );

    const command = yield* DebugCell.make;
    const notebook = yield* openNotebook();
    yield* command.invoke(Option.some(notebook.cellAt(0)));

    const code = yield* VsCodeTest.Service;
    expect((yield* code.snapshot).errorMessages).toEqual([
      expect.stringContaining("unsupported Python version"),
    ]);
  }),
  30_000,
);

// Pause at the external adapter boundary while the real kernel is running.
const startDebugging = Effect.gen(function* () {
  const adapter = yield* Adapter;
  const command = yield* DebugCell.make;
  return Effect.fnUntraced(function* (notebook: VsCodeTest.NotebookDocument) {
    const pending = yield* command
      .invoke(Option.some(notebook.cellAt(0)))
      .pipe(Effect.forkScoped);
    const session = yield* adapter.next;
    return {
      ...session,
      done: Fiber.join(pending),
      resume: Deferred.succeed(session.ready, undefined).pipe(
        Effect.andThen(Fiber.join(pending)),
      ),
    };
  });
});

it.live(
  "can retry a failed attachment and refuses to run with stale breakpoints",
  Effect.fn(function* () {
    const begin = yield* startDebugging;
    const notebook = yield* openNotebook();
    const failed = yield* begin(notebook);
    yield* Deferred.fail(
      failed.ready,
      new Debug.Error({ message: "Adapter refused to start" }),
    );
    yield* failed.done;

    // Retrying on the same kernel also requires the first source files to be released.
    const retry = yield* begin(notebook);
    notebook.insertCells(1, [
      new VsCodeTest.NotebookCellData(2, "other = 1", LanguageId.Python),
    ]);
    yield* retry.resume;
    const code = yield* VsCodeTest.Service;
    expect((yield* code.snapshot).errorMessages).toEqual([
      "Adapter refused to start",
      expect.stringContaining("changed before submission"),
    ]);
    expect(yield* Deferred.isDone(retry.detached)).toBe(true);
  }),
  30_000,
);

it.live(
  "replaces only this notebook's session and releases it on restart or close",
  Effect.fn(function* () {
    const begin = yield* startDebugging;
    const notebooks = yield* OpenNotebooks.Service;
    const code = yield* VsCodeTest.Service;
    const attach = Effect.fnUntraced(function* (
      notebook: VsCodeTest.NotebookDocument,
    ) {
      const session = yield* begin(notebook);
      yield* session.resume;
      return session.detached;
    });

    const first = yield* openNotebook();
    const second = yield* openNotebook();
    const original = yield* attach(first);
    const other = yield* attach(second);
    expect(yield* Deferred.isDone(original)).toBe(false);

    const replacement = yield* attach(first);
    expect(yield* Deferred.isDone(original)).toBe(true);

    yield* notebooks.restart(first);
    yield* Deferred.await(replacement);

    expect(yield* Deferred.isDone(other)).toBe(false);
    yield* code.closeNotebook(second);
    yield* Deferred.await(other);
  }),
  30_000,
);
