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
import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as Debug from "../../../src/platform/Debug.ts";
import * as PythonExtension from "../../../src/python/PythonExtension.ts";
import * as Fake from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import { layer, pythonExecutable } from "../../lib/hostLayer.ts";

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
            path: pythonExecutable,
            environment: undefined,
            version: undefined,
            tools: [],
            executable: {
              uri: Fake.Uri.file(pythonExecutable),
              bitness: undefined,
              sysPrefix: undefined,
            },
          },
        ]),
        subscribeEnvironmentChanges: Effect.succeed(Stream.never),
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
    Layer.provideMerge([layer, Fake.layer]),
  ),
);

const open = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = NodePath.join(yield* fs.makeTempDirectoryScoped(), "debug.py");
  yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");
  const doc = new Fake.NotebookDocument(
    NOTEBOOK_TYPE,
    Fake.Uri.file(path),
    new Fake.NotebookData([new Fake.NotebookCellData(2, "42", "mo-python")]),
  );

  const fake = yield* Fake.Service;
  yield* fake.openNotebook(doc);
  const [controller] = yield* fake.controllers;
  controller.select(doc, true);
  const controllers = yield* Controllers.Service;
  yield* controllers.resolveSelection(doc).pipe(Effect.eventually);
  return doc;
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
    const doc = yield* open();
    yield* command.invoke(Option.some(doc.cellAt(0)));

    const fake = yield* Fake.Service;
    expect((yield* fake.snapshot).errorMessages).toEqual([
      expect.stringContaining("unsupported Python version"),
    ]);
  }),
  30_000,
);

// Pause at the external adapter boundary while the real kernel is running.
const startDebugging = Effect.gen(function* () {
  const adapter = yield* Adapter;
  const command = yield* DebugCell.make;
  return Effect.fnUntraced(function* (doc: Fake.NotebookDocument) {
    const pending = yield* command
      .invoke(Option.some(doc.cellAt(0)))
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
    const doc = yield* open();
    const failed = yield* begin(doc);
    yield* Deferred.fail(
      failed.ready,
      new Debug.Error({ message: "Adapter refused to start" }),
    );
    yield* failed.done;

    // Retrying on the same kernel also requires the first source files to be released.
    const retry = yield* begin(doc);
    doc.insertCells(1, [
      new Fake.NotebookCellData(2, "other = 1", "mo-python"),
    ]);
    yield* retry.resume;
    const fake = yield* Fake.Service;
    expect((yield* fake.snapshot).errorMessages).toEqual([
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
    const fake = yield* Fake.Service;
    const attach = Effect.fnUntraced(function* (doc: Fake.NotebookDocument) {
      const session = yield* begin(doc);
      yield* session.resume;
      return session.detached;
    });

    const first = yield* open();
    const second = yield* open();
    const original = yield* attach(first);
    const other = yield* attach(second);
    expect(yield* Deferred.isDone(original)).toBe(false);

    const replacement = yield* attach(first);
    expect(yield* Deferred.isDone(original)).toBe(true);

    yield* notebooks.restart(first);
    yield* Deferred.await(replacement);

    expect(yield* Deferred.isDone(other)).toBe(false);
    yield* fake.closeNotebook(second);
    yield* Deferred.await(other);
  }),
  30_000,
);
