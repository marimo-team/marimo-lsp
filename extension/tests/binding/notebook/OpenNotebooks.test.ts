import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import { Notebook } from "@marimo-team/host";
import * as MarimoTools from "@marimo-team/tools";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  HashMap,
  Option,
  Queue,
  Result,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";
import type * as vscode from "vscode";

import type * as Analysis from "../../../src/binding/notebook/Analysis.ts";
import * as Host from "../../../src/binding/notebook/Host.ts";
import {
  type Model,
  type RunTarget,
} from "../../../src/binding/notebook/Notebook.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Run from "../../../src/binding/notebook/Run.ts";
import { NOTEBOOK_TYPE, LanguageId } from "../../../src/constants.ts";
import * as FakeKernel from "../../fake/Kernel.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(
    Layer.provideMerge(Host.layerWithSessions),
    Layer.provideMerge([VsCodeTest.layer, FakeKernel.layer, MarimoTools.layer]),
  ),
);
const host = EffectTest.make(
  OpenNotebooks.layer.pipe(
    Layer.provideMerge(Host.layerWithSessions),
    Layer.provideMerge([VsCodeTest.layer, TestEnvironment.layer]),
  ),
);
const target = { python: TestEnvironment.python };
const cell = (source: string) =>
  new VsCodeTest.NotebookCellData(2, source, LanguageId.Python);

function editorDocument(...sources: string[]) {
  return new VsCodeTest.NotebookDocument(
    NOTEBOOK_TYPE,
    VsCodeTest.Uri.file("/notebook.py"),
    new VsCodeTest.NotebookData(sources.map(cell)),
  );
}

const makeDocument = Effect.fnUntraced(function* (...sources: string[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = NodePath.join(
    yield* fs.makeTempDirectoryScoped(),
    "notebook.py",
  );
  yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");
  const document = new VsCodeTest.NotebookDocument(
    NOTEBOOK_TYPE,
    VsCodeTest.Uri.file(path),
    new VsCodeTest.NotebookData(sources.map(cell)),
  );
  yield* (yield* VsCodeTest.Service).openNotebook(document);
  return document;
});

function runCells(
  notebooks: OpenNotebooks.Interface,
  cells: readonly vscode.NotebookCell[],
  environment: RunTarget = target,
) {
  return notebooks.withRuntime(cells[0].notebook, environment, (notebook) =>
    notebook.run(cells),
  );
}

function cellResults(state: Model) {
  return state.cells.flatMap(({ cell, id }) => {
    const results = HashMap.get(state.results, id);
    return Option.isSome(results) ? [{ cell, results: results.value }] : [];
  });
}

it.effect(
  "lists open marimo documents and observes unsaved edits before a kernel exists",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const notebooks = yield* OpenNotebooks.Service;
    const document = editorDocument("10");
    yield* code.openNotebook(document);
    yield* code.openNotebook(
      new VsCodeTest.NotebookDocument(
        "jupyter-notebook",
        VsCodeTest.Uri.file("/other.ipynb"),
      ),
    );
    expect(yield* notebooks.list).toEqual([document]);
    const changes = notebooks.observe(document);
    const first = yield* changes.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(first.cells[0].cell).toBe(document.cellAt(0));
    expect(first.cells.map((c) => c.code)).toEqual(["10"]);
    expect(Option.isNone(first.runtime)).toBe(true);

    yield* code.notebookChange(document.replaceCells([cell("20")]));
    const edited = yield* changes.pipe(
      Stream.filter((state) => state.cells[0]?.code === "20"),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(edited.id).toBe(first.id);
    expect(edited.cells.map((c) => c.cell)).toEqual(document.getCells());
    expect(first.cells[0].code).toBe("10");
    yield* code.closeNotebook(document);
    expect(yield* notebooks.list).toEqual([]);
  }),
);

it.live(
  "reuses analysis after a rename and skips stale snapshots after a source edit",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const notebooks = yield* OpenNotebooks.Service;
    const document = editorDocument("before");
    yield* code.openNotebook(document);
    const snapshots = yield* Queue.unbounded<Analysis.Snapshot>();
    const stream = notebooks.observeAnalysis(document);
    const reader = yield* stream.pipe(
      Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
      Effect.forkScoped,
    );
    const initial = yield* Queue.take(snapshots);
    expect(initial.cells[0].code).toBe("before");

    const current = stream.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(yield* current).toBe(initial);

    yield* code.notebookChange(
      document.updateCellMetadata(0, { name: "renamed_cell" }),
    );
    expect(yield* current).toBe(initial);

    yield* code.notebookChange(document.replaceCells([cell("after")]));
    const edited = yield* current;
    expect(edited).toBe(yield* Queue.take(snapshots));
    expect(edited.cells[0].code).toBe("after");

    yield* code.closeNotebook(document);
    yield* Fiber.join(reader);
  }),
);

host.live(
  "shares one notebook stream across runs and readers, recovers after reset, and retries a stale run",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = NodePath.join(
      yield* fs.makeTempDirectoryScoped(),
      "cursor.py",
    );
    yield* fs.writeFileString(
      path,
      "import marimo\napp = marimo.App()\n\n@app.cell(hide_code=True)\ndef _():\n    1\n    return\n",
    );
    const hidden = cell("1");
    hidden.metadata = { config: { hide_code: true } };
    const document = new VsCodeTest.NotebookDocument(
      NOTEBOOK_TYPE,
      VsCodeTest.Uri.file(path),
      new VsCodeTest.NotebookData([hidden]),
    );
    const notebook = yield* OpenNotebooks.Service;
    yield* (yield* VsCodeTest.Service).openNotebook(document);
    const state = yield* notebook
      .observe(document)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    const reads: string[] = [];
    const submissions: number[] = [];
    let edits = 0;
    let disconnect: AbortController | undefined;
    const resumed = Promise.withResolvers<void>();
    let changeBeforeRun = false;
    const interceptRequest: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      const isEventRequest =
        url.pathname.endsWith("/events") &&
        url.pathname.includes("/notebooks/");
      const isRunRequest = url.pathname.endsWith("/runtime/runs");
      if (url.pathname.endsWith("/edits")) {
        edits++;
      }
      if (isEventRequest) {
        reads.push(headers.has("last-event-id") ? "resume" : "snapshot");
        if (headers.has("last-event-id")) {
          headers.set("last-event-id", "expired");
          resumed.resolve();
        } else {
          disconnect = new AbortController();
          return fetch(input, {
            ...init,
            signal: AbortSignal.any([
              disconnect.signal,
              ...(init?.signal ? [init.signal] : []),
            ]),
          });
        }
      }
      if (isRunRequest && changeBeforeRun) {
        changeBeforeRun = false;
        const changed = await fetch(new URL("../edits", url), {
          method: "POST",
          headers: {
            authorization: headers.get("authorization") ?? "",
            "content-type": "application/json",
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            changes: [
              {
                kind: "replace_cell",
                base_etag: "*",
                cell: { id: state.cells[0].id, code: "2" },
              },
            ],
          }),
        });
        expect(changed.status).toBe(200);
        await changed.body?.cancel();
      }
      const response = await fetch(input, { ...init, headers });
      if (isRunRequest) {
        submissions.push(response.status);
      }
      return response;
    };
    const run = runCells(notebook, document.getCells()).pipe(
      Effect.provideService(FetchHttpClient.Fetch, interceptRequest),
    );
    yield* run;
    expect(edits).toBe(1);
    yield* run;
    yield* notebook.observe(document).pipe(Stream.runHead);
    yield* notebook.observe(document).pipe(Stream.runHead);
    expect(reads).toEqual(["snapshot"]);
    disconnect?.abort();
    yield* Effect.promise(() => resumed.promise);
    yield* run;
    changeBeforeRun = true;
    yield* run;
    expect(reads).toEqual(["snapshot", "resume"]);
    expect(submissions).toEqual([202, 202, 202, 412, 202]);
    // The retry restores the source the user requested before running it.
    expect(edits).toBe(2);
  }),
  { timeout: 30_000, concurrent: true },
);

host.live(
  "runs unsaved source, streams and replays results, and detaches the editor on close",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const path = NodePath.join(directory, "example.py");
    const source =
      "import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    1\n    return\n";
    yield* fs.writeFileString(path, source);
    const document = new VsCodeTest.NotebookDocument(
      NOTEBOOK_TYPE,
      VsCodeTest.Uri.file(path),
      new VsCodeTest.NotebookData([cell("x = 23"), cell("print(x)\nx * 2")]),
    );
    const notebook = yield* OpenNotebooks.Service;
    const code = yield* VsCodeTest.Service;
    yield* code.openNotebook(document);
    const stream = notebook.observe(document);
    const ready = yield* Deferred.make<void>();
    const seen: ReturnType<typeof cellResults> = [];
    const reader = yield* stream.pipe(
      Stream.runForEach((update) =>
        Effect.gen(function* () {
          seen.push(...cellResults(update));
          yield* Deferred.succeed(ready, undefined);
        }),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(ready);
    expect(seen).toEqual([]);
    const initial = yield* runCells(notebook, document.getCells());
    const finished = yield* initial.changes.pipe(Run.completed);
    const record = finished.executions.find(
      ({ execution }) => execution.cell_id === initial.sources[1].id,
    );
    if (!record) throw new Error("Expected a completed cell result");
    expect(record.output?.media?.data).toContain("46");
    expect(
      Array.from(HashMap.values(record.consoles), (entry) => entry.content),
    ).toContainEqual(
      expect.objectContaining({
        kind: "text",
        stream: "stdout",
        text: expect.stringContaining("23"),
      }),
    );

    const firstCell = document.cellAt(0);
    const failed = yield* runCells(notebook, [firstCell], {
      python: {
        executable: NodePath.join(directory, "missing-python"),
        args: [],
      },
    }).pipe(Effect.result);
    expect(Result.isFailure(failed)).toBe(true);
    const resumed = yield* runCells(notebook, [firstCell]);
    expect(resumed.receipt.runtime_id).toBe(initial.receipt.runtime_id);

    yield* notebook.restart(document);
    const restarted = yield* runCells(notebook, [firstCell]);
    expect(restarted.receipt.runtime_id).not.toBe(initial.receipt.runtime_id);
    yield* restarted.changes.pipe(Run.completed);
    yield* notebook.stop(document);
    document.metadata.marimoLoadId = 2;
    const reloaded = [cell("print(x)\nx * 2"), cell("x = 24")];
    for (const data of reloaded) {
      data.metadata = { marimoLoadId: 2 };
    }
    document.replaceCells(reloaded);
    const next = yield* runCells(notebook, [document.cellAt(1)]);
    const reloadedRun = yield* next.changes.pipe(Run.completed);
    expect(reloadedRun.state.outcome.kind).toBe("succeeded");
    expect(
      reloadedRun.executions.map(({ execution }) => execution.cell_id),
    ).toContain(initial.sources[0].id);

    // An editor replacement, unlike a reload, creates new cells.
    document.replaceCells([cell("123"), cell("456")]);
    const replacement = yield* runCells(notebook, [document.cellAt(1)]);
    yield* replacement.changes.pipe(Run.completed);
    expect(replacement.sources[1].id).not.toBe(initial.sources[0].id);
    const replaced = yield* stream.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(HashMap.has(replaced.results, replaced.cells[0].id)).toBe(false);
    expect(yield* fs.readFileString(path)).toBe(source);
    yield* code.closeNotebook(document);
    yield* Fiber.join(reader);
    expect(
      seen.some(({ results }) =>
        results.some((r) => HashMap.size(r.consoles) > 0),
      ),
    ).toBe(true);
  }),
  { timeout: 60_000, concurrent: true },
);

it.effect(
  "keeps the notebook identity and untouched results when Python environments change",
  Effect.fn(function* () {
    const document = editorDocument("1", "2");
    const notebooks = yield* OpenNotebooks.Service;
    yield* (yield* VsCodeTest.Service).openNotebook(document);
    const [first, second] = document.getCells();
    const snapshot = notebooks
      .observe(document)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    const firstRun = yield* runCells(notebooks, [first], {
      ...target,
      controllerId: "A",
    });
    yield* firstRun.changes.pipe(Run.completed);
    const before = yield* snapshot;
    const replacement = yield* runCells(notebooks, [second], {
      controllerId: "B",
      python: { executable: "/other/python", args: [] },
    });
    yield* replacement.changes.pipe(Run.completed);
    const after = yield* snapshot;
    expect(after.id).toBe(before.id);
    expect(replacement.receipt.notebook_id).toBe(after.id);
    expect(replacement.receipt.runtime_id).not.toBe(
      firstRun.receipt.runtime_id,
    );
    expect(HashMap.getUnsafe(after.results, before.cells[0].id)[0]).toBe(
      HashMap.getUnsafe(before.results, before.cells[0].id)[0],
    );
    expect(
      after.cells.map(
        ({ id }) => HashMap.getUnsafe(after.results, id)[0].controllerId,
      ),
    ).toEqual(["A", "B"]);
    expect(
      (yield* Effect.result(notebooks.cancel(document, firstRun.receipt)))._tag,
    ).toBe("Failure");
    const removed = before.cells[0].id;
    yield* (yield* Notebook.Client).Edit({
      id: after.id,
      key: "remove-retained-cell",
      changes: [{ kind: "delete_cell", id: removed, base_etag: "*" }],
    });
    const updated = yield* notebooks.observe(document).pipe(
      Stream.filter((model) => !HashMap.has(model.results, removed)),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(HashMap.has(updated.results, after.cells[1].id)).toBe(true);
  }),
);

host.live(
  "interrupts a running cell and delivers results from the replacement kernel to the same subscriber",
  Effect.fn(function* () {
    const document = yield* makeDocument(
      'import time\nprint("started", flush=True)\nfor _ in range(200):\n    time.sleep(0.05)',
    );
    const notebook = yield* OpenNotebooks.Service;
    const records = notebook
      .observe(document)
      .pipe(Stream.map(cellResults), Stream.flattenIterable);
    const started = yield* Deferred.make<void>();
    const outcome = yield* Deferred.make<string>();
    const reader = yield* records.pipe(
      Stream.tap(({ results }) =>
        Effect.gen(function* () {
          for (const { execution, consoles } of results) {
            // Wait until Python has entered the cell before interrupting.
            if (
              Array.from(HashMap.values(consoles)).some(
                ({ content }) =>
                  content.kind === "text" && content.text.includes("started"),
              )
            ) {
              yield* Deferred.succeed(started, undefined);
            }
            if (execution.state.status === "completed") {
              yield* Deferred.succeed(outcome, execution.state.outcome.kind);
            }
          }
        }),
      ),
      Stream.filter(({ results }) =>
        results.some(({ output }) => output?.media?.data.includes("12345")),
      ),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.forkScoped,
    );
    const run = yield* runCells(notebook, document.getCells());
    const pending = yield* run.changes.pipe(
      Run.completed,
      Effect.flip,
      Effect.forkScoped,
    );
    yield* Deferred.await(started);
    yield* notebook.interrupt(document);
    expect((yield* Fiber.join(pending)).message).toContain("interrupted");
    expect(yield* Deferred.await(outcome)).toBe("cancelled");
    const events = yield* (yield* Notebook.Client)
      .Events({
        id: run.receipt.notebook_id,
        run: run.receipt.id,
        kinds: ["execution"],
      })
      .pipe(
        Stream.takeUntil((event) => event.event === "ready"),
        Stream.runCollect,
      );
    expect(
      events.find((event) => event.event === "execution")?.data.execution.state,
    ).toMatchObject({ status: "completed", outcome: { kind: "cancelled" } });
    document.replaceCells([cell("12345")]);
    const replacement = yield* runCells(notebook, document.getCells(), {
      python: { ...TestEnvironment.python, args: ["-u"] },
    });
    expect(replacement.receipt.runtime_id).not.toBe(run.receipt.runtime_id);
    expect((yield* Fiber.join(reader)).cell).toBe(document.cellAt(0));
  }),
  { timeout: 30_000, concurrent: true },
);

host.live(
  "cancels the queued run by its receipt and lets the active run finish",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const release = NodePath.join(dir, "release");
    const unexpected = NodePath.join(dir, "unexpected");
    const document = yield* makeDocument(
      `from pathlib import Path as _Path\nimport time as _time\nwhile not _Path(${JSON.stringify(release)}).exists():\n    _time.sleep(0.02)`,
      `from pathlib import Path as _Path\n_Path(${JSON.stringify(unexpected)}).touch()`,
    );
    const notebooks = yield* OpenNotebooks.Service;
    const active = yield* runCells(notebooks, [document.cellAt(0)]);
    const queued = yield* runCells(notebooks, [document.cellAt(1)]);
    expect((yield* notebooks.cancel(document, queued.receipt)).id).toBe(
      queued.receipt.id,
    );
    yield* fs.writeFileString(release, "");
    const finished = yield* active.changes.pipe(Run.completed);
    expect(finished.state).toMatchObject({ outcome: { kind: "succeeded" } });
    expect(yield* Stream.runCollect(active.changes)).toEqual([finished]);
    const cancelled = yield* queued.changes.pipe(Run.completed);
    expect(cancelled.state).toMatchObject({ outcome: { kind: "cancelled" } });
    expect(yield* fs.exists(unexpected)).toBe(false);
  }),
  { timeout: 30_000, concurrent: true },
);

it.effect(
  "isolates unsaved source and kernel lifetime for the same URI in two windows",
  Effect.fn(function* () {
    const first = editorDocument("x = 1");
    const second = editorDocument("x = 2");
    const firstWindowNotebooks = yield* OpenNotebooks.Service;
    const firstWindow = yield* VsCodeTest.Service;
    const run = Effect.fnUntraced(function* (
      notebooks: OpenNotebooks.Interface,
      document: VsCodeTest.NotebookDocument,
    ) {
      const submitted = yield* runCells(notebooks, document.getCells());
      const finished = yield* submitted.changes.pipe(Run.completed);
      return {
        runtime: submitted.receipt.runtime_id,
        source: finished.executions[0].execution.code_fingerprint,
      };
    });
    yield* firstWindow.openNotebook(first);
    const firstResult = yield* run(firstWindowNotebooks, first);
    expect(firstResult.source).toBe("x = 1");
    const firstClosed = yield* firstWindowNotebooks
      .observe(first)
      .pipe(Stream.runDrain, Effect.forkScoped);

    yield* Effect.gen(function* () {
      const secondWindowNotebooks = yield* OpenNotebooks.Service;
      const secondWindow = yield* VsCodeTest.Service;
      yield* secondWindow.openNotebook(second);
      const initial = yield* secondWindowNotebooks
        .observe(second)
        .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      expect(initial.id).toBe(first.uri.toString());
      expect(Option.isNone(initial.runtime)).toBe(true);
      expect(HashMap.size(initial.results)).toBe(0);
      const secondResult = yield* run(secondWindowNotebooks, second);
      expect(secondResult.source).toBe("x = 2");
      expect(secondResult.runtime).not.toBe(firstResult.runtime);

      yield* firstWindow.closeNotebook(first);
      yield* Fiber.join(firstClosed);
      expect(yield* run(secondWindowNotebooks, second)).toEqual(secondResult);
    }).pipe(
      Effect.provide(
        OpenNotebooks.layer.pipe(
          Layer.provideMerge(Host.layerWithSessions),
          Layer.provideMerge(VsCodeTest.layer),
          Layer.fresh,
        ),
      ),
    );
  }),
);

EffectTest.make(TestEnvironment.layer).live(
  "keeps a code-mode insertion and its output when a run arrives during the workspace edit",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = NodePath.join(
      yield* fs.makeTempDirectoryScoped(),
      "external.py",
    );
    const source =
      "import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    1\n    return\n\n@app.cell\ndef _():\n    2\n    return\n";
    yield* fs.writeFileString(path, source);
    // The user already deleted the second cell before first run.
    const document = new VsCodeTest.NotebookDocument(
      NOTEBOOK_TYPE,
      VsCodeTest.Uri.file(path),
      new VsCodeTest.NotebookData([cell("1")]),
    );
    const inserting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const vsCodeLayer = VsCodeTest.layerWith(
      {},
      {
        workspace: {
          insertNotebookCells: (notebook, insertions) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(inserting, undefined);
              yield* Deferred.await(release);
              return yield* VsCodeTest.insertNotebookCells(
                notebook,
                insertions,
              );
            }),
        },
      },
    );
    yield* Effect.gen(function* () {
      const binding = yield* OpenNotebooks.Service;
      yield* (yield* VsCodeTest.Service).openNotebook(document);
      const first = document.cellAt(0);
      const scratch = yield* binding.withRuntime(document, target, (notebook) =>
        notebook.execute(`
import marimo._code_mode as cm
async with cm.get_context() as ctx:
    anchor = ctx.cells[0].id
    cid = ctx.create_cell("6789", before=anchor, name="external")
    ctx.run_cell(cid)
async with cm.get_context() as ctx:
    ctx.run_cell(anchor)
`),
      );
      yield* Deferred.await(inserting);
      const nextRun = yield* runCells(binding, [first]).pipe(Effect.forkScoped);
      // The original cell can finish while the insertion is still pending.
      const completed = yield* scratch.changes.pipe(Run.completed);
      expect(
        completed.executions.map(({ execution }) => execution.cell_id),
      ).toContain(scratch.sources[0].id);
      expect(document.cellCount).toBe(1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(nextRun);
      const result = yield* binding.observe(document).pipe(
        Stream.map(cellResults),
        Stream.flattenIterable,
        Stream.filter(({ results }) =>
          results.some(({ output }) => output?.media?.data.includes("6789")),
        ),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      expect(result.cell).toBe(document.cellAt(0));
      expect(result.cell.document.getText()).toBe("6789");
      expect(result.cell.metadata.name).toBe("external");
      expect(document.cellAt(1)).toBe(first);
      expect(yield* fs.readFileString(path)).toBe(source);
    }).pipe(
      Effect.provide(
        OpenNotebooks.layer.pipe(
          Layer.provideMerge(Host.layerWithSessions),
          Layer.provideMerge(vsCodeLayer),
        ),
      ),
    );
  }),
  { timeout: 30_000, concurrent: true },
);

host.live(
  "syncs unsaved cells before scratch and cell execution in the same runtime",
  Effect.fn(function* () {
    const document = yield* makeDocument("value = 1");
    const notebooks = yield* OpenNotebooks.Service;
    yield* notebooks.withRuntime(
      document,
      target,
      Effect.fn(function* (notebook) {
        const first = yield* notebook.execute(
          [
            "from marimo._code_mode import get_context",
            "async with get_context() as ctx:",
            "    _codes = [cell.code for cell in ctx.cells]",
            '{"cells": _codes}',
          ].join("\n"),
        );

        const initial = yield* first.changes.pipe(Run.completed);
        const output = Run.scratchExecution(initial)?.output?.media;
        expect(JSON.parse(output?.data ?? "null")).toEqual({
          cells: ["value = 1"],
        });

        const snapshot = yield* notebooks
          .observe(document)
          .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
        expect(cellResults(snapshot)).toEqual([]);

        document.replaceCells([cell("value = 41")]);
        const run = yield* notebook.run(document.getCells());
        const second = yield* notebook.execute('{"answer": value + 1}');
        const final = yield* second.changes.pipe(Run.completed);
        const answer = Run.scratchExecution(final)?.output?.media;
        expect(JSON.parse(answer?.data ?? "null")).toEqual({ answer: 42 });

        const rerun = yield* notebook.run(document.getCells());
        yield* rerun.changes.pipe(Stream.runDrain);
        expect(
          (yield* Effect.flip(Stream.runDrain(run.changes))).message,
        ).toContain("no longer available");
      }),
    );
  }),
  { timeout: 30_000, concurrent: true },
);

host.live(
  "selects the submitted scratch execution even when a nested one fails",
  Effect.fn(function* () {
    const document = yield* makeDocument("1");
    const notebooks = yield* OpenNotebooks.Service;
    const run = yield* notebooks.withRuntime(document, target, (notebook) =>
      notebook.execute(
        [
          "from marimo._code_mode import get_context",
          "from marimo._runtime.commands import ExecuteScratchpadCommand",
          "await get_context().execute_command(ExecuteScratchpadCommand(code='1/0', request=None))",
          "42",
        ].join("\n"),
      ),
    );

    const result = yield* run.changes.pipe(Run.completed);
    expect(result.state.outcome.kind).toBe("failed");

    // Retained executions can appear in either order.
    for (const executions of [
      result.executions,
      result.executions.toReversed(),
    ]) {
      const scratch = Run.scratchExecution({ ...result, executions });
      expect(scratch?.output?.media?.data).toContain("42");
    }
  }),
  { timeout: 30_000, concurrent: true },
);

it.effect(
  "restarting the kernel releases resources owned by the previous runtime",
  Effect.fn(function* () {
    const document = editorDocument("42");
    yield* (yield* VsCodeTest.Service).openNotebook(document);
    const notebooks = yield* OpenNotebooks.Service;
    const ready = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const waiting = yield* notebooks
      .withRuntime(
        document,
        target,
        Effect.fn(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(released, undefined),
          );
          yield* Deferred.succeed(ready, undefined);
          return yield* Effect.never;
        }),
      )
      .pipe(Effect.forkScoped);

    yield* Deferred.await(ready);
    yield* notebooks.restart(document);
    expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
    expect(yield* Deferred.isDone(released)).toBe(true);
  }),
);

host.live(
  "runs a moved cell's latest edit and reattaches to the same revision and results",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const editors = yield* OpenNotebooks.Service;
    const reader = yield* Notebook.Client;
    const doc = yield* makeDocument("print(1)", "print(2)");
    const initial = yield* editors
      .observe(doc)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    const [first, moved] = initial.cells;
    const id = initial.id;
    const latest = Notebook.getRevision(reader, id);
    const before = yield* latest;
    expect(before.document.order).toEqual([first.id, moved.id]);
    yield* code.notebookChange(doc.moveCell(1, 0));
    // Submit before the workspace delivers the text change.
    doc.editCell(0, "print(42)");
    const run = yield* runCells(editors, [moved.cell]);
    const accepted = yield* latest;
    expect(accepted.document.order).toEqual([moved.id, first.id]);
    expect(accepted.cells[0].code).toBe("print(42)");
    yield* code.closeNotebook(doc);
    const result = yield* Run.completed(run.changes);
    expect(result.executions[0].execution).toMatchObject({
      cell_id: moved.id,
      code_fingerprint: accepted.cells[0].code_fingerprint,
    });
    expect((yield* latest).document).toEqual(accepted.document);
    const events = yield* reader.Events({ id, run: run.receipt.id }).pipe(
      Stream.takeUntil((event) => event.event === "ready"),
      Stream.runCollect,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "execution",
        data: { execution: result.executions[0].execution },
      }),
    );
    expect(
      events.some(
        (event) =>
          event.event === "console" &&
          event.data.console.content.kind === "text" &&
          event.data.console.content.text.includes("42"),
      ),
    ).toBe(true);

    const reopened = new VsCodeTest.NotebookDocument(
      NOTEBOOK_TYPE,
      doc.uri,
      new VsCodeTest.NotebookData([cell("print(42)"), cell("print(3)")]),
    );
    yield* code.openNotebook(reopened);
    const attached = yield* editors
      .observe(reopened)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    expect(attached.cells.map(({ id }) => id)).toEqual(accepted.document.order);
    expect(HashMap.getUnsafe(attached.results, moved.id)[0].execution).toEqual(
      result.executions[0].execution,
    );
    expect((yield* latest).cells[1].code).toBe("print(3)");
    const next = yield* runCells(editors, [reopened.cellAt(0)]);
    expect(next.receipt.runtime_id).toBe(run.receipt.runtime_id);
    yield* Run.completed(next.changes);
  }),
  { timeout: 30_000, concurrent: true },
);

it.effect(
  "resumes observers when a conflict on first access is resolved",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const editors = yield* OpenNotebooks.Service;
    const doc = editorDocument("1");
    const text = VsCodeTest.createTestTextDocument(doc.uri, "python", "2");
    Object.assign(doc, { isDirty: true });
    Object.assign(text, { isDirty: true });
    yield* code.setActiveTextEditor(
      Option.some(VsCodeTest.createTestTextEditor(text)),
    );
    yield* code.openNotebook(doc);
    const reader = yield* editors
      .observe(doc)
      .pipe(
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
        Effect.forkScoped,
      );
    expect(
      (yield* Effect.flip(runCells(editors, doc.getCells()))).message,
    ).toContain("both have unsaved edits");
    Object.assign(text, { isDirty: false });
    yield* code.notebookChange(doc.editCell(0, "3"));
    expect((yield* Fiber.join(reader)).cells[0].code).toBe("3");
  }),
);

it.effect(
  "keeps a stale editor draft out of the kernel and preserves another client's edit on reopen",
  Effect.fn(function* () {
    const code = yield* VsCodeTest.Service;
    const editors = yield* OpenNotebooks.Service;
    const client = yield* Notebook.Client;
    const doc = editorDocument("1");
    yield* code.openNotebook(doc);
    const { id, cells } = yield* editors
      .observe(doc)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    const latest = Notebook.getRevision(client, id);
    const remote = yield* client.Edit({
      id,
      key: "remote",
      changes: [
        {
          kind: "replace_cell",
          cell: { id: cells[0].id, code: "2" },
          base_etag: (yield* latest).cells[0].etag,
        },
      ],
    });
    doc.editCell(0, "3");
    expect(
      (yield* Effect.flip(runCells(editors, doc.getCells()))).message,
    ).toContain("another client");
    expect((yield* latest).document).toEqual(remote.document);
    yield* code.closeNotebook(doc);
    const reopened = editorDocument("1");
    yield* code.openNotebook(reopened);
    expect(
      (yield* Effect.flip(runCells(editors, reopened.getCells()))).message,
    ).toContain("another client");
    expect((yield* latest).cells[0].code).toBe("2");
    reopened.editCell(0, "2");
    const run = yield* runCells(editors, reopened.getCells());
    expect(run.sources[0].id).toBe(cells[0].id);
  }),
);
