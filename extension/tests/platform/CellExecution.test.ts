import { expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";

import * as CellExecution from "../../src/platform/CellExecution.ts";
import * as Fake from "../fake/VsCodeValues.ts";

const output = CellExecution.makeOutputs(Fake);

function setup() {
  const slots = [output.text("old"), output.text("another")];
  const { notebook } = Fake.makeNotebookEditor("/test/outputs.py", {
    data: {
      cells: [{ kind: 2, languageId: "python", value: "1", outputs: slots }],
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
      yield* execution.update({ status: "queued" });
      expect(task.start).not.toHaveBeenCalled();
      const running = { status: "running", startedAt: 10 } as const;
      yield* execution.update(running, slots);
      const replacement = output.stdout("new");
      const extra = output.text("tail");
      yield* execution.update(running, [slots[0], replacement, extra]);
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
        status: "completed",
        success: true,
        completedAt: 20,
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
        execution.update({ status: "completed", success: false }, []),
      );
      expect(task.end).toHaveBeenCalledWith(false, undefined);
      expect(execution.active).toBe(false);
      yield* execution.update({ status: "running" });
      yield* execution.end;
      expect(create).toHaveBeenCalledTimes(2);
      expect(task.start).toHaveBeenCalledTimes(2);
      expect(task.end).toHaveBeenCalledTimes(2);
    }),
);
