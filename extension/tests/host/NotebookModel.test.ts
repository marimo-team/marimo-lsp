import { expect, it } from "@effect/vitest";
import * as S from "@marimo-team/host-protocol/Schemas";
import { HashMap } from "effect";

import * as Model from "../../src/host/NotebookModel.ts";

const id = S.CellId.make("A");
const tag = S.Etag.make("v1");
const document = S.Document.make({
  notebook_id: S.NotebookId.make("notebook"),
  order: [id],
  app_config: {},
  etag: tag,
  saved_etag: null,
  order_etag: tag,
  app_config_etag: tag,
  version: 1,
});
const cell = S.Cell.make({
  id,
  notebook_id: document.notebook_id,
  code: "1",
  name: "_",
  version: 1,
  etag: tag,
  code_fingerprint: S.CodeFingerprint.make("one"),
  config: {
    column: null,
    disabled: false,
    hide_code: false,
    expand_output: false,
  },
});

it("publishes complete document revisions at ready and at the end of a live edit", () => {
  const initial = Model.update(Model.empty, {
    _tag: "ReceivedDocument",
    document,
  });
  const staged = Model.update(initial, { _tag: "ReceivedCell", cell });
  expect(staged.revision).toBeUndefined();
  const ready = Model.update(staged, { _tag: "ReceivedReady" });
  const edited = Model.update(ready, {
    _tag: "ReceivedCell",
    cell: { ...cell, code: "2", version: 2 },
  });
  expect(edited.revision).toBe(ready.revision);
  const next = Model.update(edited, {
    _tag: "ReceivedDocument",
    document: { ...document, version: 2 },
  });
  expect(next.revision?.document.version).toBe(2);
  expect(next.revision && HashMap.getUnsafe(next.revision.cells, id).code).toBe(
    "2",
  );
  expect(Model.update(next, { _tag: "ReceivedReset" })).toBe(Model.empty);
});

it("keeps a predecessor's output through a queued rerun, even if its output arrived first", () => {
  const execution = S.Execution.make({
    id: S.ExecutionId.make("e"),
    cell_id: id,
    created_at: null,
    code_fingerprint: cell.code_fingerprint,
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
  const output = {
    _tag: "ReceivedOutput",
    output: S.Output.make({
      id: S.ItemId.make("o"),
      execution_id: execution.id,
      media: { mimetype: "text/plain", data: "1" },
    }),
  } as const;
  const before = Model.update(Model.empty, output);
  expect(Model.resultsFor(before, id)).toEqual([]);
  const message = Model.Message.cases.ReceivedExecution.make({ execution });
  const after = Model.update(before, message);
  expect(Model.affectedCell(before, message)).toBe(id);
  expect(Model.resultsFor(after, id)).toMatchObject([
    { execution, output: output.output },
  ]);
  const rerun = S.Execution.make({
    ...execution,
    id: S.ExecutionId.make("rerun"),
    state: { status: "queued" },
  });
  const queued = Model.update(after, {
    _tag: "ReceivedExecution",
    execution: rerun,
  });
  expect(Model.resultsFor(queued, id)).toMatchObject([
    { execution, output: output.output },
    { execution: rerun },
  ]);
  const removed = Model.Message.cases.RemovedExecution.make({
    id: execution.id,
  });
  expect(Model.affectedCell(queued, removed)).toBe(id);
  expect(Model.resultsFor(Model.update(queued, removed), id)).toMatchObject([
    { execution: rerun },
  ]);
});
