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

// Finish each delivery after the notebook has processed the stream element.
const input = <A>() =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<{
      value: A;
      handled: Deferred.Deferred<void>;
    }>();
    const stream = Stream.fromQueue(queue).pipe(
      Stream.flatMap(({ value, handled }) =>
        Stream.concat(
          Stream.succeed(value),
          Stream.fromEffectDrain(Deferred.succeed(handled, undefined)),
        ),
      ),
    );
    const send = Effect.fnUntraced(function* (value: A) {
      const handled = yield* Deferred.make<void>();
      yield* Queue.offer(queue, { value, handled });
      yield* Deferred.await(handled);
    });
    return { stream, send };
  });

const start = Effect.fnUntraced(function* (doc: Fake.NotebookDocument) {
  const records = yield* input<readonly Kernel.Event[]>();
  const edits = yield* input<Kernel.CodeModeChange>();
  const launcher = vi
    .spyOn(Kernel, "open")
    .mockImplementation(({ notebookId }) => {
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
        run: () => run,
        cancel: () => run,
        control: () => Effect.void,
        events: records.stream,
        codeModeChanges: edits.stream,
      });
    });
  yield* Effect.addFinalizer(() => Effect.sync(() => launcher.mockRestore()));
  const notebook = yield* Notebook.make(doc);
  yield* notebook.run(doc.getCells(), { pythonExecutable: "python" });
  const current = notebook.changes.pipe(
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  );
  return { current, records, edits };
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
    const notebook = yield* start(doc).pipe(
      Effect.provide([editor, hostLayer]),
    );
    const initial = yield* notebook.current;
    yield* notebook.edits.send(change);
    expect(yield* notebook.current).toBe(initial);
    yield* notebook.edits.send(change);
    expect((yield* notebook.current).cells.map((cell) => cell.id)).toEqual([
      id,
      other,
    ]);
    yield* notebook.edits.send(change);
    expect(attempts).toBe(2);
    expect(doc.cellCount).toBe(2);
  }),
);

it.effect(
  "keeps a predecessor's output through a queued rerun, even if its output arrived first",
  () =>
    Effect.gen(function* () {
      const doc = document();
      doc.insertCells(0, [new Fake.NotebookCellData(2, "1", "python")]);
      const notebook = yield* start(doc);
      const id = (yield* notebook.current).cells[0].id;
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
        yield* notebook.records.send([event]);
        const state = yield* notebook.current;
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
