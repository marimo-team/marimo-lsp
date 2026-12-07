import * as Vitest from "@effect/vitest";

import {
  type Message,
  Message as M,
  type Model,
  cellViews,
  empty,
  update,
} from "../../src/binding/NotebookState.ts";
import { execution, output, text } from "./fixtures.ts";

const fold = (...messages: ReadonlyArray<Message>): Model =>
  messages.reduce(update, empty);

Vitest.describe("NotebookState", () => {
  Vitest.it("is synced once the stream is ready", () => {
    Vitest.expect(fold().synced).toBe(false);
    Vitest.expect(fold(M.ReceivedReady()).synced).toBe(true);
  });

  Vitest.it("shows each cell's latest execution with what it produced", () => {
    const model = fold(
      M.ReceivedExecution({ execution: execution("e1", "a") }),
      M.ReceivedOutput({
        output: output("e1", { mimetype: "text/plain", data: "1" }),
      }),
      M.ReceivedExecution({ execution: execution("e2", "a") }),
      M.ReceivedOutput({
        output: output("e2", { mimetype: "text/plain", data: "2" }),
      }),
      M.ReceivedConsole({ console: text("c2", "e2", 2, "stdout", "second") }),
      M.ReceivedConsole({ console: text("c1", "e2", 1, "stdout", "first") }),
    );
    const view = cellViews(model).get("a");
    Vitest.expect(view?.execution.id).toBe("e2");
    Vitest.expect(view?.output?.media?.data).toBe("2");
    Vitest.expect(view?.console.map((entry) => entry.id)).toEqual(["c1", "c2"]);
  });

  Vitest.it("leaves out executions without a cell", () => {
    const model = fold(
      M.ReceivedExecution({ execution: execution("e1", null) }),
    );
    Vitest.expect(cellViews(model).size).toBe(0);
  });

  Vitest.it("removes what an execution produced with it", () => {
    const model = fold(
      M.ReceivedExecution({ execution: execution("e1", "a") }),
      M.ReceivedOutput({ output: output("e1", null) }),
      M.ReceivedConsole({ console: text("c1", "e1", 0, "stdout", "x") }),
      M.ReceivedExecutionRemoved({ id: "e1" }),
    );
    Vitest.expect(model.executions.size).toBe(0);
    Vitest.expect(model.outputs.size).toBe(0);
    Vitest.expect(model.consoles.size).toBe(0);
  });

  Vitest.it("drops everything on reset", () => {
    const model = fold(
      M.ReceivedReady(),
      M.ReceivedExecution({ execution: execution("e1", "a") }),
      M.ReceivedReset(),
    );
    Vitest.expect(model).toBe(empty);
  });
});
