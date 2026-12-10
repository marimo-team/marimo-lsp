import { expect, it } from "@effect/vitest";
import * as S from "@marimo-team/host-protocol/Schemas";
import { HashMap, Option } from "effect";

import * as Document from "../../../src/host/notebook/Document.ts";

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
  const initial = Document.update(Document.empty, {
    event: "document",
    data: { document },
  });
  const staged = Document.update(initial, { event: "cell", data: { cell } });
  expect(Option.isNone(staged.revision)).toBe(true);
  const ready = Document.update(staged, { event: "ready", id: "1", data: {} });
  expect(
    Document.update(ready, {
      event: "custom",
      id: "2",
      data: {
        time: S.Timestamp.make("2026-01-01T00:00:00Z"),
        custom: { type: "test.notification", data: null },
      },
    }),
  ).toBe(ready);
  const edited = Document.update(ready, {
    event: "cell",
    data: { cell: { ...cell, code: "2", version: 2 } },
  });
  expect(edited.revision).toBe(ready.revision);
  const next = Document.update(edited, {
    event: "document",
    data: { document: { ...document, version: 2 } },
  });
  const revision = Option.getOrThrow(next.revision);
  expect(revision.document.version).toBe(2);
  expect(HashMap.getUnsafe(revision.cells, id).code).toBe("2");
  expect(Document.update(next, { event: "reset", data: {} })).toBe(
    Document.empty,
  );
});
