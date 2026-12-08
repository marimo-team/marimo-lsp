/** Exercise the VS Code boundary with a real private host and successive kernels. */
import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Result,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";

import { NOTEBOOK_TYPE, LanguageId } from "../../src/constants.ts";
import * as HostNotebook from "../../src/host/HostNotebook.ts";
import * as Fake from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";
import { layer, pythonExecutable } from "../lib/hostLayer.ts";

const it = EffectTest.make(
  HostNotebook.layer.pipe(Layer.provideMerge([Fake.layer, layer])),
);
const target = { pythonExecutable };
const cell = (source: string) =>
  new Fake.NotebookCellData(2, source, LanguageId.Python);

it.live(
  "resumes unchanged documents, rebuilds on reset, and retries a rejected run once",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = NodePath.join(
      yield* fs.makeTempDirectoryScoped(),
      "cursor.py",
    );
    yield* fs.writeFileString(
      path,
      "import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    1\n    return\n",
    );
    const document = new Fake.NotebookDocument(
      NOTEBOOK_TYPE,
      Fake.Uri.file(path),
      new Fake.NotebookData([cell("1")]),
    );
    const reads: string[] = [];
    const submissions: number[] = [];
    let reset = false;
    let changeBefore: "run" | "resume" | undefined;
    const observe: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      const checking = url.searchParams.get("kinds") === "document,cell";
      const running = url.pathname.endsWith("/runtime/runs");
      if (checking) {
        reads.push(headers.has("last-event-id") ? "resume" : "snapshot");
        if (reset) {
          headers.set("last-event-id", "expired");
          reset = false;
        }
      }
      if (
        (checking && changeBefore === "resume") ||
        (running && changeBefore === "run")
      ) {
        changeBefore = undefined;
        const edits = new URL(running ? "../edits" : "edits", url);
        const changed = await fetch(edits, {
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
                cell: { id: "Hbol", code: "2" },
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
    const notebook = yield* HostNotebook.Service;
    const run = notebook
      .run(document.getCells(), target)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, observe));
    yield* run;
    yield* run;
    reset = true;
    yield* run;
    expect(reads.splice(0)).toEqual(["snapshot", "resume", "resume"]);
    changeBefore = "resume";
    yield* run;
    expect(reads.splice(0)).toEqual(["resume", "snapshot"]);
    yield* run;
    changeBefore = "run";
    yield* run;
    expect(reads).toEqual(["snapshot", "resume", "snapshot"]);
    expect(submissions).toEqual([202, 202, 202, 202, 202, 412, 202]);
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
    const notebook = yield* HostNotebook.Service;
    const fake = yield* Fake.Service;
    yield* fake.openNotebook(document);
    const stream = notebook.subscribe(document);
    const ready = yield* Deferred.make<void>();
    const seen: HostNotebook.CellEvent[] = [];
    const reader = yield* stream.pipe(
      Stream.runForEach((update) =>
        Effect.gen(function* () {
          seen.push(...update.events);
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
        Stream.map((update) => update.events),
        Stream.flattenIterable,
        Stream.filterMap(({ cell, event }) =>
          cell.document.getText() === source &&
          event.event === "execution" &&
          event.data.execution.state.status === "completed" &&
          event.data.execution.runtime_id !== previousRuntime
            ? Result.succeed({ cell, execution: event.data.execution })
            : Result.failVoid,
        ),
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
    const records = snapshot.events
      .filter((e) => e.cell === document.cellAt(1))
      .map((e) => e.event);
    expect(
      records.find((e) => e.event === "output")?.data.output.media?.data,
    ).toContain("46");
    expect(
      records
        .filter((e) => e.event === "console")
        .map((e) => e.data.console.content),
    ).toContainEqual(
      expect.objectContaining({
        kind: "text",
        stream: "stdout",
        text: expect.stringContaining("23"),
      }),
    );

    yield* notebook.restart(document);
    yield* notebook.run([document.cellAt(0)], target);
    const restarted = yield* finished("x = 23", result.execution.runtime_id);
    yield* notebook.stop(document);
    document.replaceCells([cell("print(x)\nx * 2"), cell("x = 24")]);
    yield* notebook.run([document.cellAt(1)], target);
    const next = yield* finished("x = 24", restarted.execution.runtime_id);
    expect(next.cell).toBe(document.cellAt(1));
    expect(next.execution).toMatchObject({
      cell_id: "Hbol",
      state: { outcome: { kind: "succeeded" } },
    });
    expect(yield* fs.readFileString(path)).toBe(source);
    yield* fake.closeNotebook(document);
    yield* Fiber.join(reader);
    expect(seen.some(({ event }) => event.event === "console")).toBe(true);
  }),
  60_000,
);

it.live(
  "interrupts a running cell and switches an existing subscription to a replacement child",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const path = NodePath.join(directory, "interrupt.py");
    yield* fs.writeFileString(path, "import marimo\napp = marimo.App()\n");
    const document = new Fake.NotebookDocument(
      NOTEBOOK_TYPE,
      Fake.Uri.file(path),
      new Fake.NotebookData([
        cell(
          'import time\nprint("started", flush=True)\nfor _ in range(200):\n    time.sleep(0.05)',
        ),
      ]),
    );
    const notebook = yield* HostNotebook.Service;
    const records = notebook.subscribe(document).pipe(
      Stream.map((update) => update.events),
      Stream.flattenIterable,
    );
    const started = yield* Deferred.make<void>();
    const outcome = yield* Deferred.make<string>();
    const reader = yield* records.pipe(
      Stream.tap(({ event }) =>
        Effect.gen(function* () {
          // The host can mark an execution running before Python enters the cell.
          if (event.event === "console") {
            const { content } = event.data.console;
            if (content.kind === "text" && content.text.includes("started"))
              yield* Deferred.succeed(started, undefined);
          }
          if (event.event === "execution") {
            const { state } = event.data.execution;
            if (state.status === "completed")
              yield* Deferred.succeed(outcome, state.outcome.kind);
          }
        }),
      ),
      Stream.filter(
        ({ event }) =>
          event.event === "output" &&
          event.data.output.media?.data.includes("12345") === true,
      ),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.forkScoped,
    );
    yield* notebook.run(document.getCells(), target);
    yield* Deferred.await(started);
    yield* notebook.interrupt(document);
    expect(yield* Deferred.await(outcome)).toBe("cancelled");
    document.replaceCells([cell("12345")]);
    // Two spellings of the repo interpreter exercise the target switch on every platform.
    const executable = [
      NodePath.dirname(pythonExecutable),
      ".",
      NodePath.basename(pythonExecutable),
    ].join(NodePath.sep);
    yield* notebook.run(document.getCells(), { pythonExecutable: executable });
    expect((yield* Fiber.join(reader)).cell).toBe(document.cellAt(0));
  }),
  30_000,
);
