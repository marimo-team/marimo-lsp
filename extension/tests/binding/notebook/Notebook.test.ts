import { expect, it } from "@effect/vitest";
import { Kernel } from "@marimo-team/host";
import * as S from "@marimo-team/host-protocol/Schemas";
import type { WidgetEvent } from "@marimo-team/host/Widgets";
import * as MarimoTools from "@marimo-team/tools";
import {
  Deferred,
  Effect,
  HashMap,
  Layer,
  Option,
  Queue,
  Stream,
} from "effect";

import * as Host from "../../../src/binding/notebook/Host.ts";
import * as Notebook from "../../../src/binding/notebook/Notebook.ts";
import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as FakeKernel from "../../fake/Kernel.ts";
import * as Fake from "../../fake/VsCode.ts";

const makeDoc = () =>
  new Fake.NotebookDocument(NOTEBOOK_TYPE, Fake.Uri.file("/notebook.py"));

it.effect("pasting a cell gives it a new ID and preserves the original", () =>
  Effect.gen(function* () {
    const doc = makeDoc();
    const cell = new Fake.NotebookCellData(2, "1", "python");
    doc.insertCells(0, [cell]);
    yield* (yield* Fake.Service).openNotebook(doc);
    const notebook = yield* Notebook.attach(doc).pipe(
      Effect.provide(
        yield* Layer.build(
          Host.layerWithSessions.pipe(
            Layer.provide([MarimoTools.layer, FakeKernel.layer]),
          ),
        ),
      ),
    );
    const current = notebook.changes.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    const original = (yield* current).cells[0];
    const copy = new Fake.NotebookCellData(2, "1", "python");
    copy.metadata = { id: original.id };
    doc.insertCells(0, [copy]);
    yield* notebook.refreshFromEditor;
    const [pasted, moved] = (yield* current).cells;
    expect(moved.id).toBe(original.id);
    expect(pasted.id).not.toBe(original.id);
  }).pipe(Effect.provide(Fake.layer)),
);

const startNotebook = Effect.fnUntraced(function* (
  doc: Fake.NotebookDocument,
  cellInsertions: Stream.Stream<Kernel.CellInsertion> = Stream.empty,
) {
  const kernelEvents = yield* Queue.unbounded<readonly Kernel.Event[]>();
  const kernels = Kernel.Service.of({
    open: () =>
      Effect.succeed(
        FakeKernel.connection(Stream.fromQueue(kernelEvents), {
          cellInsertions,
        }),
      ),
  });

  yield* (yield* Fake.Service).openNotebook(doc);
  const notebook = yield* Notebook.attach(doc).pipe(
    Effect.provide(
      yield* Layer.build(
        Host.layerWithSessions.pipe(
          Layer.provide([
            MarimoTools.layer,
            Layer.succeed(Kernel.Service, kernels),
          ]),
        ),
      ),
    ),
  );
  yield* notebook.withRuntime(
    { python: { executable: "python", args: [] } },
    () => Effect.void,
  );

  return {
    refresh: notebook.refreshFromEditor,
    changes: notebook.changes,
    widgets: notebook.widgets,
    kernelEvents,
  };
});

it.effect(
  "opens a split with current widget traits and buffers, then forwards live messages",
  () =>
    Effect.gen(function* () {
      const doc = makeDoc();
      const notebook = yield* startNotebook(doc);

      const widgets = notebook.widgets(new Fake.NotebookEditor(doc));
      const widget = (event: WidgetEvent) =>
        Kernel.Event.Widget({ widget: event });

      yield* Queue.offer(notebook.kernelEvents, [
        widget({
          _tag: "ModelOpened",
          modelId: "widget",
          state: { label: "original", data: null },
          buffers: ["AQI="],
          bufferPaths: [["data"]],
        }),
        widget({
          _tag: "ModelUpdated",
          modelId: "widget",
          state: { label: "updated", data: "plain" },
          buffers: ["Aw=="],
          bufferPaths: [["pixels"]],
        }),
        widget({
          _tag: "ModelMessage",
          modelId: "widget",
          content: "old",
          buffers: [],
        }),
      ]);

      yield* notebook.changes.pipe(
        Stream.filter((m) => HashMap.has(m.widgets.models, "widget")),
        Stream.runHead,
      );

      const live = widget({
        _tag: "ModelMessage",
        modelId: "widget",
        content: "live",
        buffers: [],
      });

      const events = yield* widgets.subscribe;
      // The consumer can start after a live-only event arrives.
      yield* Queue.offer(notebook.kernelEvents, [live]);
      const received = yield* events.pipe(Stream.take(2), Stream.runCollect);

      expect(received).toMatchObject([
        {
          _tag: "ModelOpened",
          modelId: "widget",
          state: { label: "updated", data: "plain" },
          buffers: ["Aw=="],
          bufferPaths: [["pixels"]],
        },
        { _tag: "ModelMessage", modelId: "widget", content: "live" },
      ]);
    }).pipe(Effect.provide(Fake.layer)),
);

it.effect(
  "shows an editor's write to its siblings before the kernel updates it",
  () =>
    Effect.gen(function* () {
      const doc = makeDoc();
      const notebook = yield* startNotebook(doc);

      const sender = notebook.widgets(new Fake.NotebookEditor(doc));
      const sibling = notebook.widgets(new Fake.NotebookEditor(doc));

      const event = (value: number) =>
        Kernel.Event.Widget({
          widget: { _tag: "ElementValueChanged", elementId: "cell-0", value },
        });

      yield* Queue.offer(notebook.kernelEvents, [event(0)]);

      yield* notebook.changes.pipe(
        Stream.filter((model) => HashMap.has(model.widgets.values, "cell-0")),
        Stream.runHead,
      );
      const senderEvents = yield* sender.subscribe;
      const siblingEvents = yield* sibling.subscribe;
      yield* sender.setUIElementValues({
        objectIds: ["cell-0"],
        values: [7],
      });

      yield* Queue.offer(notebook.kernelEvents, [event(8)]);

      expect(
        yield* senderEvents.pipe(Stream.take(2), Stream.runCollect),
      ).toMatchObject([{ value: 0 }, { value: 8 }]);
      expect(
        yield* siblingEvents.pipe(Stream.take(3), Stream.runCollect),
      ).toMatchObject([{ value: 0 }, { value: 7 }, { value: 8 }]);
      const replay = yield* sibling.subscribe;
      expect(
        yield* replay.pipe(Stream.take(1), Stream.runCollect),
      ).toMatchObject([{ value: 8 }]);
    }).pipe(Effect.provide(Fake.layer)),
);

it.effect("applies a code-mode batch once the editor accepts it", () =>
  Effect.gen(function* () {
    const doc = makeDoc();
    const id = S.CellId.make("A");
    const other = S.CellId.make("B");
    const change = {
      order: [id, other],
      created: new Map(
        [id, other].map((id) => [id, { id, code: "1" }] as const),
      ),
    };

    const rejected = yield* Deferred.make<void>();
    let attempts = 0;
    const editor = Fake.layerWith(
      {},
      {
        workspace: {
          insertNotebookCells: (document, insertions) =>
            Effect.suspend(() =>
              ++attempts === 1
                ? Deferred.succeed(rejected, undefined).pipe(Effect.as(false))
                : Fake.insertNotebookCells(document, insertions),
            ),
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

    const notebook = yield* startNotebook(doc, edits).pipe(
      Effect.provide(editor),
    );
    const current = notebook.changes.pipe(
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    const initial = yield* current;

    yield* send;
    yield* Deferred.await(rejected);
    expect((yield* current).cells).toBe(initial.cells);

    yield* send;
    yield* notebook.refresh;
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
      const doc = makeDoc();
      doc.insertCells(0, [new Fake.NotebookCellData(2, "1", "python")]);

      const notebook = yield* startNotebook(doc);

      const states = yield* Stream.toQueue(notebook.changes, {
        capacity: "unbounded",
      });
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
        yield* Queue.offer(notebook.kernelEvents, [event]);
        return yield* Queue.take(states);
      });

      const before = yield* receive(Kernel.Event.Output({ output }));
      expect(
        Option.getOrElse(HashMap.get(before.results, id), () => []),
      ).toEqual([]);

      const after = yield* receive(Kernel.Event.Execution({ execution }));
      expect(HashMap.getUnsafe(after.results, id)).toMatchObject([
        { execution, output },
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
        { execution, output },
        { execution: rerun },
      ]);

      const removed = yield* receive(
        Kernel.Event.ExecutionRemoved({ id: execution.id }),
      );
      expect(HashMap.getUnsafe(removed.results, id)).toMatchObject([
        { execution: rerun },
      ]);
    }).pipe(Effect.provide(Fake.layer)),
);
