import { expect, it } from "@effect/vitest";
import * as S from "@marimo-team/host-protocol/Schemas";
import {
  Deferred,
  Effect,
  HashMap,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect";
import { vi } from "vitest";

import * as Notebook from "../../../src/binding/notebook/Notebook.ts";
import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as Kernel from "../../../src/host/notebook/Kernel.ts";
import * as Fake from "../../fake/VsCode.ts";
import { layer as hostLayer } from "../../lib/hostLayer.ts";

const document = () =>
  new Fake.NotebookDocument(NOTEBOOK_TYPE, Fake.Uri.file("/notebook.py"));

it.effect(
  "preserves IDs from the file and assigns each inserted cell one ID",
  () =>
    Effect.gen(function* () {
      const doc = document();
      const original = new Fake.NotebookCellData(2, "1", "python");
      original.metadata = { id: "Hbol" };
      const missingId = new Fake.NotebookCellData(2, "0", "python");
      missingId.metadata = { id: "" };
      doc.insertCells(0, [original, missingId]);
      let sequence = 0;
      const notebook = yield* Notebook.make(doc).pipe(
        Effect.provideService(Notebook.CellIds, {
          create: () => S.CellId.make(`new-${++sequence}`),
        }),
      );
      for (const source of ["2", "3"]) {
        doc.insertCells(0, [new Fake.NotebookCellData(2, source, "python")]);
        yield* notebook.refreshFromEditor;
      }
      const state = yield* notebook.changes.pipe(
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      expect(state.cells.map((cell) => [cell.code, cell.id])).toEqual([
        ["3", "new-3"],
        ["2", "new-2"],
        ["1", "Hbol"],
        ["0", "new-1"],
      ]);
    }).pipe(Effect.provide([Fake.layer, hostLayer])),
);

const startNotebook = Effect.fnUntraced(function* (
  doc: Fake.NotebookDocument,
  codeModeChanges: Stream.Stream<Kernel.CodeModeChange> = Stream.empty,
) {
  const kernelEvents = yield* Queue.unbounded<readonly Kernel.Event[]>();
  using makeKernel = vi.spyOn(Kernel, "make");
  makeKernel.mockImplementationOnce(({ notebookId }) => {
    const run = Effect.succeed(
      S.Run.make({
        id: S.RunId.make("run"),
        notebook_id: notebookId,
        runtime_id: S.RuntimeId.make("runtime"),
        state: { status: "queued" },
        origin: { kind: "runtime" },
        created_at: S.Timestamp.make("2026-01-01T00:00:00Z"),
      }),
    );
    return Effect.succeed({
      widgetClient: {
        setUIElementValues: () => Effect.void,
        sendModelValue: () => Effect.void,
        invokeFunction: () => Effect.void,
      },
      run: () => run,
      cancel: () => run,
      interrupt: Effect.void,
      restart: Effect.void,
      stop: Effect.void,
      events: Stream.fromQueue(kernelEvents),
      codeModeChanges,
    });
  });
  const notebook = yield* Notebook.make(doc);
  yield* notebook.run(doc.getCells(), { pythonExecutable: "python" });
  return { changes: notebook.changes, kernelEvents };
});

it.effect("applies a code-mode batch once the editor accepts it", () =>
  Effect.gen(function* () {
    const doc = document();
    const id = S.CellId.make("A");
    const other = S.CellId.make("B");
    const change = {
      order: [id, other],
      created: new Map(
        [id, other].map((id) => [id, { id, code: "1" }] as const),
      ),
    };
    let attempts = 0;
    const editor = Fake.layerWith(
      {},
      {
        workspace: {
          applyEdit: (edit) =>
            Effect.sync(() => {
              if (++attempts === 1) return false;
              for (const insertion of Fake.getNotebookEdits(edit, doc.uri))
                doc.insertCells(insertion.range.start, insertion.newCells);
              return true;
            }),
        },
      },
    );
    const deliveries = yield* Queue.unbounded<Deferred.Deferred<void>>();
    const edits = Stream.fromQueue(deliveries).pipe(
      Stream.flatMap((handled) =>
        Stream.concat(
          Stream.succeed(change),
          Stream.fromEffectDrain(Deferred.succeed(handled, undefined)),
        ),
      ),
    );
    const send = Effect.gen(function* () {
      const handled = yield* Deferred.make<void>();
      yield* Queue.offer(deliveries, handled);
      yield* Deferred.await(handled);
    });
    const { changes } = yield* startNotebook(doc, edits).pipe(
      Effect.provide([editor, hostLayer]),
    );
    const current = changes.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    const initial = yield* current;
    yield* send;
    expect(yield* current).toBe(initial);
    yield* send;
    expect((yield* current).cells.map((cell) => cell.id)).toEqual([id, other]);
    yield* send;
    expect(attempts).toBe(2);
    expect(doc.cellCount).toBe(2);
  }),
);

it.effect(
  "keeps the previous output during a queued rerun when output arrives before its execution",
  () =>
    Effect.gen(function* () {
      const doc = document();
      doc.insertCells(0, [new Fake.NotebookCellData(2, "1", "python")]);
      const { changes, kernelEvents } = yield* startNotebook(doc);
      const states = yield* Stream.toQueue(changes, { capacity: "unbounded" });
      const id = (yield* Queue.take(states)).cells[0].id;
      const execution = S.Execution.make({
        id: S.ExecutionId.make("e"),
        cell_id: id,
        created_at: null,
        code_fingerprint: S.CodeFingerprint.make("one"),
        run_id: null,
        runtime_id: null,
        caused_by_id: null,
        state: {
          status: "completed",
          started_at: null,
          completed_at: null,
          outcome: { kind: "succeeded" },
          depends_on: {},
        },
      });
      const output = S.Output.make({
        id: S.ItemId.make("o"),
        execution_id: execution.id,
        media: { mimetype: "text/plain", data: "1" },
      });
      const receive = Effect.fnUntraced(function* (event: Kernel.Event) {
        yield* Queue.offer(kernelEvents, [event]);
        const state = yield* Queue.take(states);
        expect(Schema.is(Notebook.Model)(state)).toBe(true);
        return state;
      });
      const before = yield* receive(Kernel.Event.Output({ output }));
      expect(
        Option.getOrElse(HashMap.get(before.results, id), () => []),
      ).toEqual([]);
      const after = yield* receive(Kernel.Event.Execution({ execution }));
      expect(HashMap.getUnsafe(after.results, id)).toMatchObject([
        { execution: Option.some(execution), output: Option.some(output) },
      ]);
      const rerun = S.Execution.make({
        ...execution,
        id: S.ExecutionId.make("rerun"),
        state: { status: "queued" },
      });
      const queued = yield* receive(
        Kernel.Event.Execution({ execution: rerun }),
      );
      expect(HashMap.getUnsafe(queued.results, id)).toMatchObject([
        { execution: Option.some(execution), output: Option.some(output) },
        { execution: Option.some(rerun) },
      ]);
      const removed = yield* receive(
        Kernel.Event.ExecutionRemoved({ id: execution.id }),
      );
      expect(HashMap.getUnsafe(removed.results, id)).toMatchObject([
        { execution: Option.some(rerun) },
      ]);
    }).pipe(Effect.provide([Fake.layer, hostLayer])),
);
