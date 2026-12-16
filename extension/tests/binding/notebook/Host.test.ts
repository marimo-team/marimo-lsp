import { expect } from "@effect/vitest";
import { Catalog, Notebook } from "@marimo-team/host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Layer, Option, Stream } from "effect";

import * as Host from "../../../src/binding/notebook/Host.ts";
import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as VsCode from "../../../src/platform/VsCode.ts";
import * as Fake from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(
  Host.layer.pipe(Layer.provideMerge([Fake.layer, MarimoTools.layer])),
);
const uri = Fake.Uri.file("/analysis.py");
const id = Schemas.NotebookId.make(uri.toString());
const source =
  "import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    x = 2\n";
const list = Host.Service.use((host) => host.registerNotebook(uri));

const read = Effect.gen(function* () {
  const notebooks = yield* Notebook.Client;
  const events = yield* notebooks.Events({ id }).pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.runCollect,
  );
  const cells = events.flatMap((event) =>
    event.event === "cell" ? [event.data.cell] : [],
  );
  const document = events.find((event) => event.event === "document")?.data
    .document;
  if (!document) throw new Error("Missing document");
  return { cells, document };
});

it.effect(
  "host edits and IDs survive closing the editor that supplied the draft",
  () =>
    Effect.gen(function* () {
      const code = yield* Fake.Service;
      const notebooks = yield* Notebook.Client;
      const input = new Fake.NotebookCellData(2, "x = 1", "python");
      input.metadata = { id: "copied" };
      const data = new Fake.NotebookData([input]);
      data.metadata = { app_config: { width: "full" } };
      const doc = new Fake.NotebookDocument(NOTEBOOK_TYPE, uri, data);
      Object.assign(doc, { isDirty: true });
      yield* code.openNotebook(doc);
      yield* list;
      const initial = yield* read;
      expect(initial.document.saved_etag).toBeNull();
      expect(initial.document.app_config).toEqual({ width: "full" });
      const cell = initial.cells[0];
      expect(cell.id).not.toBe("copied");
      expect(cell.code).toBe("x = 1");
      yield* notebooks.Edit({
        id,
        key: "edit",
        changes: [
          {
            kind: "replace_cell",
            cell: { id: cell.id, code: "x = 3" },
            base_etag: cell.etag,
          },
        ],
      });
      yield* code.closeNotebook(doc);
      const next = yield* read;
      expect(next.cells).toMatchObject([{ id: cell.id, code: "x = 3" }]);
    }),
);

it.effect(
  "a dirty source buffer takes precedence once the conflicting notebook edit is resolved",
  () =>
    Effect.gen(function* () {
      const code = yield* Fake.Service;
      const doc = new Fake.NotebookDocument(NOTEBOOK_TYPE, uri);
      Object.assign(doc, { isDirty: true });
      const text = Fake.createTestTextDocument(uri, "python", source);
      Object.assign(text, { isDirty: true });
      yield* code.openNotebook(doc);
      yield* code.setActiveTextEditor(
        Option.some(Fake.createTestTextEditor(text)),
      );
      yield* list;
      expect((yield* Effect.flip(read))._tag).toBe("ConflictProblem");
      Object.assign(doc, { isDirty: false });
      const draft = yield* read;
      expect(draft.cells).toMatchObject([{ code: "x = 2" }]);
      expect(draft.document.saved_etag).toBeNull();
    }),
);

it.effect("reads a closed notebook from the workspace on first access", () =>
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    yield* list;
    yield* code.workspace.fs.writeFile(uri, new TextEncoder().encode(source));
    const saved = yield* read;
    expect(saved.cells).toMatchObject([{ code: "x = 2" }]);
    expect(saved.document.saved_etag).toBe(saved.document.etag);
  }),
);

it.effect(
  "lists metadata without loading the file and leaves saves to VS Code",
  () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Client;
      const notebooks = yield* Notebook.Client;
      yield* list;
      const events = yield* catalog.Events({}).pipe(
        Stream.takeUntil((event) => event.event === "ready"),
        Stream.runCollect,
      );
      expect(events).toMatchObject([
        { event: "host", data: { host: { operations: ["notebook.edit"] } } },
        { event: "project", data: { project: { operations: [] } } },
        {
          event: "notebook",
          data: { notebook: { id, operations: ["notebook.edit"] } },
        },
        { event: "ready" },
      ]);
      expect((yield* Effect.flip(read))._tag).toBe("NotFoundProblem");
      const code = yield* Fake.Service;
      const setup = new Fake.NotebookCellData(2, "import math", "python");
      setup.metadata = { isSetup: true };
      yield* code.openNotebook(
        new Fake.NotebookDocument(
          NOTEBOOK_TYPE,
          uri,
          new Fake.NotebookData([setup]),
        ),
      );
      expect((yield* read).cells[0].id).toBe("setup");
      expect(
        (yield* Effect.flip(notebooks.Save({ id, key: "save" })))._tag,
      ).toBe("ForbiddenProblem");
    }),
);
