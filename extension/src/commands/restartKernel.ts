import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Option } from "effect";

import * as Mirror from "../binding/Mirror.ts";
import { defineCommand } from "../commands.ts";
import * as Client from "../host/Client.ts";
import * as VsCode from "../platform/VsCode.ts";
import type { NotebookTarget } from "./Invocation.ts";
import { MarimoCommands } from "./MarimoCommands.ts";

/** Asks the host to restart the notebook's runtime, as any client would. */
const handler = Effect.fn("command.restartKernel")(function* (
  target: Option.Option<NotebookTarget>,
) {
  const code = yield* VsCode.Service;
  const mirror = yield* Mirror.Service;
  const client = yield* Client.Service;

  const notebookId = Option.flatMap(target, ({ document }) =>
    mirror.idOf(document),
  );
  if (Option.isNone(notebookId)) {
    yield* code.window.showInformationMessage(
      "No marimo notebook editor is currently open",
    );
    return;
  }
  yield* client.Notebook.restart({
    params: { notebookId: Schemas.NotebookId.make(notebookId.value) },
    headers: { idempotencyKey: crypto.randomUUID() },
  }).pipe(
    Effect.catchTag("NoRuntimeProblem", () =>
      code.window.showInformationMessage(
        "This notebook does not have a running kernel",
      ),
    ),
  );
});

export default defineCommand(MarimoCommands.restartKernel, handler);
