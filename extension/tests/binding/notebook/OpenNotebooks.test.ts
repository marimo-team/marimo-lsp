/** Exercise the VS Code boundary with a real private host and successive kernels. */
import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  HashMap,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";

import { Model } from "../../../src/binding/notebook/Notebook.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import { NOTEBOOK_TYPE, LanguageId } from "../../../src/constants.ts";
import * as Fake from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import { layer, pythonExecutable } from "../../lib/hostLayer.ts";

const it = EffectTest.make(
  OpenNotebooks.layer.pipe(Layer.provideMerge([Fake.layer, layer])),
);
const target = { pythonExecutable };
const cell = (source: string) =>
  new Fake.NotebookCellData(2, source, LanguageId.Python);

function cellResults(state: Model) {
  return state.cells.flatMap(({ cell, id }) => {
    const results = HashMap.get(state.results, id);
    return Option.isSome(results) ? [{ cell, results: results.value }] : [];
  });
}

it.live(
  "lists open marimo documents and observes unsaved edits before a host exists",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const host = yield* OpenNotebooks.Service;
    const doc = new Fake.NotebookDocument(
      NOTEBOOK_TYPE,
      Fake.Uri.file("/unopened.py"),
      new Fake.NotebookData([cell("10")]),
    );
    yield* fake.openNotebook(doc);
    yield* fake.openNotebook(
      new Fake.NotebookDocument(
        "jupyter-notebook",
        Fake.Uri.file("/other.ipynb"),
      ),
    );
    expect(yield* host.list).toEqual([doc]);
    const observe = host.observe(doc);
    const first = yield* observe.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(Schema.is(Model)(first)).toBe(true);
    expect(first.cells[0].cell).toBe(doc.cellAt(0));
    expect(first.cells.map((c) => c.code)).toEqual(["10"]);
    expect(Option.isNone(first.runtime)).toBe(true);

    doc.replaceCells([cell("20")]);
    yield* fake.notebookChange({
      notebook: doc,
      metadata: undefined,
      cellChanges: [],
      contentChanges: [
        {
          range: new Fake.NotebookRange(0, 1),
          removedCells: [first.cells[0].cell],
          addedCells: doc.getCells(),
        },
      ],
    });
    const edited = yield* observe.pipe(
      Stream.filter((state) => state.cells[0]?.code === "20"),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(edited.id).toBe(first.id);
    expect(edited.cells.map((c) => c.cell)).toEqual(doc.getCells());
    expect(first.cells[0].code).toBe("10");
    yield* fake.closeNotebook(doc);
    expect(yield* host.list).toEqual([]);
  }),
);

it.live(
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
    const document = new Fake.NotebookDocument(
      NOTEBOOK_TYPE,
      Fake.Uri.file(path),
      new Fake.NotebookData([hidden]),
    );
    const notebook = yield* OpenNotebooks.Service;
    const state = yield* notebook
      .observe(document)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    const reads: string[] = [];
    const submissions: number[] = [];
    let edits = 0;
    let disconnect: AbortController | undefined;
    const resumed = Promise.withResolvers<void>();
    let changeBeforeRun = false;
    const observe: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      const checking =
        url.pathname.endsWith("/events") &&
        url.pathname.includes("/notebooks/");
      const running = url.pathname.endsWith("/runtime/runs");
      if (url.pathname.endsWith("/edits")) edits++;
      if (checking) {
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
      if (running && changeBeforeRun) {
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
      if (running) submissions.push(response.status);
      return response;
    };
    const run = notebook
      .run(document.getCells(), target)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, observe));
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
  30_000,
);

it.live(
  "runs unsaved source, streams and replays results, and releases the host on close",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const path = NodePath.join(directory, "example.py");
    const source =
      "import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    1\n    return\n";
    yield* fs.writeFileString(path, source);
    const document = new Fake.NotebookDocument(
      NOTEBOOK_TYPE,
      Fake.Uri.file(path),
      new Fake.NotebookData([cell("x = 23"), cell("print(x)\nx * 2")]),
    );
    const notebook = yield* OpenNotebooks.Service;
    const fake = yield* Fake.Service;
    yield* fake.openNotebook(document);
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
    yield* notebook.run(document.getCells(), target);

    // A fresh subscription also works when all requested work has already finished.
    const finished = (source: string, previousRuntime?: string | null) =>
      stream.pipe(
        Stream.map(cellResults),
        Stream.flattenIterable,
        Stream.filterMap(({ cell, results }) => {
          const execution = results.find(
            ({ execution }) =>
              execution.value.state.status === "completed" &&
              execution.value.runtime_id !== previousRuntime,
          )?.execution.value;
          return execution && cell.document.getText() === source
            ? Result.succeed({ cell, execution })
            : Result.failVoid;
        }),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
    const result = yield* finished("print(x)\nx * 2");
    expect(result.execution.state).toMatchObject({
      outcome: { kind: "succeeded" },
    });
    const snapshot = yield* stream.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    const [record] =
      cellResults(snapshot).find(({ cell }) => cell === document.cellAt(1))
        ?.results ?? [];
    if (!record) throw new Error("Expected a completed cell result");
    expect(
      Option.getOrThrow(
        Option.flatMapNullishOr(record.output, ({ media }) => media),
      ).data,
    ).toContain("46");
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
    const failed = yield* notebook
      .run([firstCell], {
        pythonExecutable: NodePath.join(directory, "missing-python"),
      })
      .pipe(Effect.result);
    expect(Result.isFailure(failed)).toBe(true);
    const resumed = yield* notebook.run([firstCell], target);
    expect(resumed?.runtime_id).toBe(result.execution.runtime_id);

    expect(yield* fs.readFileString(path)).toBe(source);
    yield* fake.closeNotebook(document);
    yield* Fiber.join(reader);
    expect(
      seen.some(({ results }) =>
        results.some((r) => HashMap.size(r.consoles) > 0),
      ),
    ).toBe(true);
  }),
  60_000,
);

it.live(
  "cancels the queued run by its receipt and lets the active run finish",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const path = NodePath.join(dir, "queue.py");
    const release = NodePath.join(dir, "release");
    const unexpected = NodePath.join(dir, "unexpected");
    yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");
    const document = new Fake.NotebookDocument(
      NOTEBOOK_TYPE,
      Fake.Uri.file(path),
      new Fake.NotebookData([
        cell(
          `from pathlib import Path as _Path\nimport time as _time\nwhile not _Path(${JSON.stringify(release)}).exists():\n    _time.sleep(0.02)`,
        ),
        cell(
          `from pathlib import Path as _Path\n_Path(${JSON.stringify(unexpected)}).touch()`,
        ),
      ]),
    );
    const host = yield* OpenNotebooks.Service;
    const active = yield* host.run([document.cellAt(0)], target);
    const queued = yield* host.run([document.cellAt(1)], target);
    if (!active || !queued) throw new Error("Expected two run receipts");
    expect((yield* host.cancel(document, queued)).id).toBe(queued.id);
    yield* fs.writeFileString(release, "");
    const finished = yield* host.observe(document).pipe(
      Stream.filter((state) => {
        const a = HashMap.get(state.runs, active.id);
        const b = HashMap.get(state.runs, queued.id);
        return (
          a._tag === "Some" &&
          a.value.state.status === "completed" &&
          b._tag === "Some" &&
          b.value.state.status === "completed"
        );
      }),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(HashMap.getUnsafe(finished.runs, active.id).state).toMatchObject({
      outcome: { kind: "succeeded" },
    });
    expect(HashMap.getUnsafe(finished.runs, queued.id).state).toMatchObject({
      outcome: { kind: "cancelled" },
    });
    expect(yield* fs.exists(unexpected)).toBe(false);
  }),
  30_000,
);

it.live(
  "isolates unsaved source and kernel lifetime for the same URI in two windows",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const uri = Fake.Uri.file(NodePath.join(directory, "notebook.py"));
    yield* fs.writeFileString(
      uri.fsPath,
      "import marimo\napp = marimo.App()\n",
    );
    const open = (value: number) =>
      new Fake.NotebookDocument(
        NOTEBOOK_TYPE,
        uri,
        new Fake.NotebookData([cell(`x = ${value}`), cell("x * 10")]),
      );
    const first = open(1);
    const second = open(2);
    const firstWindow = yield* OpenNotebooks.Service;
    const firstEditor = yield* Fake.Service;
    const run = Effect.fnUntraced(function* (
      host: OpenNotebooks.Interface,
      doc: Fake.NotebookDocument,
    ) {
      const receipt = yield* host.run(doc.getCells(), target);
      if (!receipt) throw new Error("Expected a notebook run");
      const state = yield* host.observe(doc).pipe(
        Stream.filter((model) =>
          cellResults(model).some(
            ({ cell, results }) =>
              cell === doc.cellAt(1) &&
              results.some(
                ({ execution, output }) =>
                  execution.value.run_id === receipt.id &&
                  execution.value.state.status === "completed" &&
                  Option.isSome(output),
              ),
          ),
        ),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      const result = HashMap.getUnsafe(state.results, state.cells[1].id).find(
        ({ execution }) => execution.value.run_id === receipt.id,
      );
      return {
        runtime: receipt.runtime_id,
        output: result && Option.getOrThrow(result.output).media?.data,
      };
    });
    yield* firstEditor.openNotebook(first);
    const a = yield* run(firstWindow, first);
    expect(a.output).toContain("10");
    const firstClosed = yield* firstWindow
      .observe(first)
      .pipe(Stream.runDrain, Effect.forkScoped);

    yield* Effect.gen(function* () {
      const host = yield* OpenNotebooks.Service;
      yield* (yield* Fake.Service).openNotebook(second);
      const initial = yield* host
        .observe(second)
        .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      expect(initial.id).toBe(uri.toString());
      expect(Option.isNone(initial.runtime)).toBe(true);
      expect(HashMap.size(initial.results)).toBe(0);
      const b = yield* run(host, second);
      expect(b.output).toContain("20");
      expect(b.runtime).not.toBe(a.runtime);

      yield* firstEditor.closeNotebook(first);
      yield* Fiber.join(firstClosed);
      expect(yield* run(host, second)).toEqual(b);
    }).pipe(
      Effect.provide(OpenNotebooks.layer.pipe(Layer.provideMerge(Fake.layer))),
    );
  }),
  30_000,
);
