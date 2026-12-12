import { expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";

import * as CellExecution from "../../../src/platform/Notebooks/CellExecution.ts";
import * as CellOutput from "../../../src/platform/Notebooks/CellOutput.ts";
import * as Fake from "../../fake/VsCode/Notebooks.ts";

const output = CellOutput.make(Fake);

function setup() {
  const slots = [output.text("old"), output.text("another")];
  const { notebook } = Fake.makeNotebookEditor("/test/example.jsnb", {
    notebookType: "example.javascript",
    data: {
      cells: [
        { kind: 2, languageId: "javascript", value: "1", outputs: slots },
      ],
    },
  });
  const task = {
    cell: notebook.cellAt(0),
    start: vi.fn(),
    end: vi.fn(),
    replaceOutput: vi.fn(async () => {}),
    replaceOutputItems: vi.fn(async () => {}),
    appendOutput: vi.fn(async () => {}),
  };
  const create = vi.fn(() => task);
  return { task, slots, create, execution: CellExecution.make(create) };
}

it.effect(
  "starts once, preserves unchanged slots and appends only new output",
  () =>
    Effect.gen(function* () {
      const { task, slots, create, execution } = setup();
      yield* execution.update({ id: "a", state: { status: "queued" } });
      expect(task.start).not.toHaveBeenCalled();
      const running = {
        id: "a",
        state: { status: "running", startedAt: 10 },
      } as const;
      yield* execution.update({ ...running, outputs: slots });
      const replacement = output.stdout("new");
      const extra = output.text("tail");
      yield* execution.update({
        ...running,
        outputs: [slots[0], replacement, extra],
      });
      expect(create).toHaveBeenCalledOnce();
      expect(task.start).toHaveBeenCalledOnce();
      expect(task.start).toHaveBeenCalledWith(10);
      expect(task.replaceOutput).toHaveBeenCalledOnce();
      expect(task.replaceOutputItems).toHaveBeenCalledOnce();
      expect(task.replaceOutputItems).toHaveBeenCalledWith(
        replacement.items,
        slots[1],
      );
      expect(task.appendOutput).toHaveBeenCalledWith([extra]);
      yield* execution.update({
        id: "a",
        state: { status: "completed", success: true, completedAt: 20 },
      });
      yield* execution.end;
      expect(task.end).toHaveBeenCalledOnce();
      expect(task.end).toHaveBeenCalledWith(true, 20);
    }),
);

it.effect(
  "finishes on a failed output write and creates a fresh task on rerun",
  () =>
    Effect.gen(function* () {
      const { task, create, execution } = setup();
      task.replaceOutput.mockRejectedValueOnce(new Error("closed"));
      yield* Effect.flip(
        execution.update({
          id: "a",
          state: { status: "completed", success: false },
          outputs: [],
        }),
      );
      expect(task.end).toHaveBeenCalledWith(false, undefined);
      yield* execution.update({ id: "b", state: { status: "running" } });
      yield* execution.end;
      expect(create).toHaveBeenCalledTimes(2);
      expect(task.start).toHaveBeenCalledTimes(2);
      expect(task.end).toHaveBeenCalledTimes(2);
    }),
);

it.effect("ends a superseded task before creating its replacement", () =>
  Effect.gen(function* () {
    const { task, create, execution } = setup();
    yield* execution.update({ id: "a", state: { status: "running" } });
    yield* execution.update({ id: "b", state: { status: "queued" } });
    expect(task.end).toHaveBeenCalledWith(undefined, undefined);
    expect(task.end.mock.invocationCallOrder[0]).toBeLessThan(
      create.mock.invocationCallOrder[1],
    );
    yield* execution.update({
      id: "b",
      state: { status: "completed", success: true },
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(task.start).toHaveBeenCalledTimes(2);
    expect(task.end).toHaveBeenLastCalledWith(true, undefined);
  }),
);

it.effect("skips a replayed completion but still renders late output", () =>
  Effect.gen(function* () {
    const { task, slots, create, execution } = setup();
    const completed = {
      id: "a",
      state: { status: "completed", success: true },
    } as const;
    yield* execution.update({ ...completed, outputs: slots });
    yield* execution.update(completed);
    yield* execution.update({ ...completed, outputs: [...slots] });
    expect(create).toHaveBeenCalledOnce();
    const late = output.stdout("done");
    yield* execution.update({ ...completed, outputs: [...slots, late] });
    expect(task.appendOutput).toHaveBeenCalledWith([late]);
    expect(task.end).toHaveBeenCalledTimes(2);
  }),
);
