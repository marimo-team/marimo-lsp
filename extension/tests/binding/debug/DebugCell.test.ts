import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  HashMap,
  Layer,
  Option,
  Queue,
  Schema,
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
      `
listening = False
subprocesses = True

def configure(*, subProcess):
    global subprocesses
    subprocesses = subProcess

def listen(address):
    global listening
    assert not subprocesses
    assert address == ("127.0.0.1", 0) and not listening
    listening = True
    return ("127.0.0.1", 12345)
`,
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
  "explains a missing kernel or Python Debugger before running a cell",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const python = yield* PythonExtension.Service;
    const command = yield* DebugCell.make.pipe(
      Effect.provideService(PythonExtension.Service, {
        ...python,
        debuggerPackagePath: Effect.succeed(undefined),
      }),
    );

    const doc = yield* open();
    const cell = Option.some(doc.cellAt(0));
    yield* command.invoke(cell);

    const [controller] = yield* fake.controllers;
    const controllers = yield* Controllers.Service;
    const selection = yield* controllers.resolveSelection(doc);
    controller.select(doc, false);
    yield* Effect.flip(controllers.resolveSelection(doc)).pipe(
      Effect.eventually,
    );
    expect(selection.isCurrent()).toBe(false);
    yield* command.invoke(cell);

    expect((yield* fake.snapshot).errorMessages).toEqual([
      expect.stringContaining("ms-python.debugpy"),
      expect.stringContaining("Select a Python kernel"),
    ]);
  }),
);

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

it.live(
  "discards a pending attachment on interrupt, failed startup, or cell replacement",
  Effect.fn(function* () {
    const adapter = yield* Adapter;
    const command = yield* DebugCell.make;
    const notebooks = yield* OpenNotebooks.Service;
    const doc = yield* open();
    const debug = command.invoke(Option.some(doc.cellAt(0)));

    const pending = yield* debug.pipe(Effect.forkScoped);
    const first = yield* adapter.next;
    yield* notebooks.interrupt(doc);
    yield* Deferred.await(first.detached);
    yield* Fiber.await(pending);

    const failed = yield* debug.pipe(Effect.forkScoped);
    const second = yield* adapter.next;
    const fs = yield* FileSystem.FileSystem;
    const snapshot = yield* notebooks
      .observe(doc)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    const [record] = HashMap.values(snapshot.recordsByExecution);
    const { paths } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({ paths: Schema.Record(Schema.String, Schema.String) }),
      ),
    )(record.output?.media?.data);
    const path = paths[snapshot.cells[0].id];
    expect(yield* fs.readFileString(path)).toBe("42");

    yield* Deferred.fail(
      second.ready,
      new Debug.Error({ message: "Adapter refused to start" }),
    );
    yield* Fiber.join(failed);
    yield* Deferred.await(second.detached);
    expect(yield* fs.exists(path)).toBe(false);

    // The target is still valid, but the source map no longer covers the notebook.
    const edited = yield* debug.pipe(Effect.forkScoped);
    const third = yield* adapter.next;
    doc.insertCells(1, [
      new Fake.NotebookCellData(2, "other = 1", "mo-python"),
    ]);
    yield* Deferred.succeed(third.ready, undefined);
    yield* Fiber.join(edited);
    yield* Deferred.await(third.detached);

    const changed = yield* debug.pipe(Effect.forkScoped);
    const fourth = yield* adapter.next;
    doc.replaceCells([
      new Fake.NotebookCellData(2, "raise AssertionError", "mo-python"),
    ]);
    yield* Deferred.succeed(fourth.ready, undefined);
    yield* Fiber.join(changed);
    yield* Deferred.await(fourth.detached);

    const fake = yield* Fake.Service;
    expect((yield* fake.snapshot).errorMessages).toEqual([
      "Adapter refused to start",
      expect.stringContaining("changed before submission"),
      expect.stringContaining("no longer in this notebook"),
    ]);

    const model = yield* notebooks
      .observe(doc)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    expect(
      Array.from(HashMap.values(model.runs), (run) => run.origin.kind),
    ).not.toContain("cells");
  }),
  30_000,
);

it.live(
  "replaces only this notebook's session and releases it on restart or close",
  Effect.fn(function* () {
    const adapter = yield* Adapter;
    const command = yield* DebugCell.make;
    const notebooks = yield* OpenNotebooks.Service;
    const fake = yield* Fake.Service;

    const attach = Effect.fnUntraced(function* (doc: Fake.NotebookDocument) {
      const pending = yield* command
        .invoke(Option.some(doc.cellAt(0)))
        .pipe(Effect.forkScoped);
      const session = yield* adapter.next;
      yield* Deferred.succeed(session.ready, undefined);
      yield* Fiber.join(pending);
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

    const restarted = yield* attach(first);
    yield* fake.closeNotebook(first);
    yield* Deferred.await(restarted);

    expect(yield* Deferred.isDone(other)).toBe(false);
    yield* notebooks.stop(second);
    yield* Deferred.await(other);
  }),
  30_000,
);
