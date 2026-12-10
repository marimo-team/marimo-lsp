import { expect, it } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { HashMap, Option, Schema } from "effect";

import * as Model from "../../../src/host/notebook/Model.ts";

const id = Schemas.CellId.make("A");
const tag = Schemas.Etag.make("v1");
const document = Schemas.Document.make({
  notebook_id: Schemas.NotebookId.make("notebook"),
  order: [id],
  app_config: {},
  etag: tag,
  saved_etag: null,
  order_etag: tag,
  app_config_etag: tag,
  version: 1,
});
const cell = Schemas.Cell.make({
  id,
  notebook_id: document.notebook_id,
  code: "1",
  name: "_",
  version: 1,
  etag: tag,
  code_fingerprint: Schemas.CodeFingerprint.make("one"),
  config: {
    column: null,
    disabled: false,
    hide_code: false,
    expand_output: false,
  },
});

it("publishes complete document revisions at ready and at the end of a live edit", () => {
  const initial = Model.update(Model.empty, {
    event: "document",
    data: { document },
  });
  const staged = Model.update(initial, { event: "cell", data: { cell } });
  expect(Option.isNone(staged.revision)).toBe(true);
  const ready = Model.update(staged, { event: "ready", id: "1", data: {} });
  expect(
    Model.update(ready, {
      event: "custom",
      id: "2",
      data: {
        time: Schemas.Timestamp.make("2026-01-01T00:00:00Z"),
        custom: { type: "test.notification", data: null },
      },
    }),
  ).toBe(ready);
  const edited = Model.update(ready, {
    event: "cell",
    data: { cell: { ...cell, code: "2", version: 2 } },
  });
  expect(edited.revision).toBe(ready.revision);
  const next = Model.update(edited, {
    event: "document",
    data: { document: { ...document, version: 2 } },
  });
  const revision = Option.getOrThrow(next.revision);
  expect(revision.document.version).toBe(2);
  expect(HashMap.getUnsafe(revision.cells, id).code).toBe("2");
  expect(Model.update(next, { event: "reset", data: {} })).toBe(Model.empty);
});

it("keeps a predecessor's output through a queued rerun, even if its output arrived first", () => {
  const execution = Schemas.Execution.make({
    id: Schemas.ExecutionId.make("e"),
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
  const output = Schemas.Output.make({
    id: Schemas.ItemId.make("o"),
    execution_id: execution.id,
    media: { mimetype: "text/plain", data: "1" },
  });
  const before = Model.update(Model.empty, {
    event: "output",
    data: { output },
  });
  expect(Schema.is(Model.Model)(before)).toBe(true);
  const isExecutionItems = Schema.is(Model.ExecutionItems);
  expect(
    isExecutionItems(HashMap.getUnsafe(before.results, execution.id)),
  ).toBe(false);
  expect(Model.resultsFor(before, id)).toEqual([]);
  const event = { event: "execution", data: { execution } } as const;
  const after = Model.update(before, event);
  expect(isExecutionItems(HashMap.getUnsafe(after.results, execution.id))).toBe(
    true,
  );
  expect(Model.affectedCell(before, event)).toBe(id);
  expect(Model.resultsFor(after, id)).toMatchObject([
    { execution: Option.some(execution), output: Option.some(output) },
  ]);
  const rerun = Schemas.Execution.make({
    ...execution,
    id: Schemas.ExecutionId.make("rerun"),
    state: { status: "queued" },
  });
  const queued = Model.update(after, {
    event: "execution",
    data: { execution: rerun },
  });
  expect(Model.resultsFor(queued, id)).toMatchObject([
    { execution: Option.some(execution), output: Option.some(output) },
    { execution: Option.some(rerun) },
  ]);
  const removed = {
    event: "execution.removed",
    data: { id: execution.id },
  } as const;
  expect(Model.affectedCell(queued, removed)).toBe(id);
  expect(Model.resultsFor(Model.update(queued, removed), id)).toMatchObject([
    { execution: Option.some(rerun) },
  ]);
});
