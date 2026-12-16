import * as NodePath from "node:path";

import { assert, expect } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Layer, Option, Stream } from "effect";
import { ChildProcess } from "effect/process";

import * as Host from "../../../src/binding/notebook/Host.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import { LanguageId, NOTEBOOK_TYPE } from "../../../src/constants.ts";
import * as Connection from "../../../src/lsp/client/Connection.ts";
import * as Documents from "../../../src/lsp/client/Documents.ts";
import * as Edits from "../../../src/lsp/client/Edits.ts";
import * as Protocol from "../../../src/lsp/client/Protocol.ts";
import * as Notebook from "../../../src/lsp/documents/Notebook.ts";
import * as Lsp from "../../../src/lsp/Lsp.ts";
import * as VsCodeTest from "../../fake/VsCode.ts";
import { Range } from "../../fake/VsCode/Text.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import * as TestEnvironment from "../../lib/TestEnvironment.ts";

const it = EffectTest.make(
  Notebook.layer.pipe(
    Layer.provide(
      OpenNotebooks.layer.pipe(Layer.provideMerge(Host.layerWithSessions)),
    ),
    Layer.provideMerge([VsCodeTest.layer, TestEnvironment.layer]),
  ),
);

it.live(
  "rejects stale Ruff reports and requests when notebook cells change",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const rootUri = VsCodeTest.Uri.file(root).toString();
    const ruffExecutable = NodePath.join(
      NodePath.dirname(TestEnvironment.pythonExecutable),
      process.platform === "win32" ? "ruff.exe" : "ruff",
    );
    const documents = yield* Documents.Service;
    const ruffLayer = Connection.layer({
      features: [documents],
      initialize: {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: "test" }],
        initializationOptions: { settings: { lint: { select: ["F821"] } } },
      },
    }).pipe(
      Layer.provide(
        Protocol.layer(
          ChildProcess.make(ruffExecutable, ["server"], { cwd: root }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const connection = yield* Connection.Service;

      // Ruff can publish diagnostics as soon as the notebook layer starts.
      const reports = yield* connection.subscribe(
        "textDocument/publishDiagnostics",
      );

      const code = yield* VsCodeTest.Service;
      const pythonCell = (source: string) =>
        new VsCodeTest.NotebookCellData(2, source, LanguageId.Python);
      const notebook = new VsCodeTest.NotebookDocument(
        NOTEBOOK_TYPE,
        VsCodeTest.Uri.file(NodePath.join(root, "example.py")),
        new VsCodeTest.NotebookData([pythonCell("x")]),
      );
      const cell = notebook.cellAt(0).document;
      yield* code.openNotebook(notebook);

      const session = yield* documents.synchronize(connection, []);
      const waitForSync = session.waitForSync(cell);
      const report = yield* reports.pipe(
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      const original = yield* Effect.fromOption(
        yield* session.resolveDocument(report.uri, report.version),
      );

      // Defining x elsewhere invalidates the report without editing this cell.
      yield* code.notebookChange(
        notebook.insertCells(1, [pythonCell("x = 10")]),
      );
      expect(original.sourceMap.isCurrent()).toBe(false);
      const current = yield* Effect.fromOption(yield* waitForSync);
      expect(
        yield* session.resolveDocument(report.uri, report.version),
      ).toEqual(Option.none());

      // Only the new snapshot can apply a multi-cell edit to the added cell.
      const added = notebook.cellAt(1).document.uri.toString();
      const range = Lsp.Range.create(0, 0, 0, 1);
      expect(original.sourceMap.toEditor(added, range)).toEqual(Option.none());
      expect(Option.isSome(current.toEditor(added, range))).toBe(true);

      // A request for an intermediate edit must not run against a newer version.
      yield* code.notebookChange(notebook.editCell(0, "y="));
      const pending = yield* waitForSync.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* code.notebookChange(notebook.editCell(0, "y=x"));
      expect(yield* Fiber.join(pending)).toEqual(Option.none());

      yield* code.closeNotebook(notebook);
      expect(yield* waitForSync).toEqual(Option.none());
    }).pipe(Effect.scoped, Effect.provide(ruffLayer));
  }),
  30_000,
);

const typeChecker = EffectTest.make(
  Notebook.layerForTypeCheckers.pipe(
    Layer.provide(
      OpenNotebooks.layer.pipe(Layer.provideMerge(Host.layerWithSessions)),
    ),
    Layer.provideMerge([VsCodeTest.layer, TestEnvironment.layer]),
  ),
);

typeChecker.live(
  "keeps rewrites with their request and rejects late unversioned diagnostics",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const executable = NodePath.join(
      NodePath.dirname(TestEnvironment.pythonExecutable),
      process.platform === "win32" ? "ty.exe" : "ty",
    );
    const documents = yield* Documents.Service;
    const tyLayer = Connection.layer({
      features: [documents],
      initialize: {
        processId: process.pid,
        rootUri: null,
        workspaceFolders: [],
      },
    }).pipe(
      Layer.provide(
        Protocol.layer(
          ChildProcess.make(executable, ["server"], { cwd: root }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const connection = yield* Connection.Service;
      const code = yield* VsCodeTest.Service;
      const notebook = new VsCodeTest.NotebookDocument(
        NOTEBOOK_TYPE,
        VsCodeTest.Uri.file(NodePath.join(root, "example.py")),
        new VsCodeTest.NotebookData([
          new VsCodeTest.NotebookCellData(
            2,
            "_x = _missing",
            LanguageId.Python,
          ),
          new VsCodeTest.NotebookCellData(2, "value = 1", LanguageId.Python),
        ]),
      );
      const editedCell = notebook.cellAt(0).document;
      yield* code.openNotebook(notebook);
      const reports = yield* connection.subscribe(
        "textDocument/publishDiagnostics",
      );
      const session = yield* documents.synchronize(connection, []);
      const waitForSync = session
        .waitForSync(editedCell)
        .pipe(Effect.flatMap(Effect.fromOption));
      // Wait for ty to report the only error before requesting the source map.
      const report = yield* reports.pipe(
        Stream.filter((report) => report.diagnostics.length > 0),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      const sourceMap = yield* waitForSync;
      const range = new Range(0, 5, 0, 13);
      const { uri, range: serverRange } = sourceMap.toServer(editedCell, range);
      expect(report.uri).toBe(uri);
      const [diagnostic] = report.diagnostics;
      assert(typeof diagnostic.message === "string");
      const tag = diagnostic.message.match(/__mo_\w+/)?.[0];
      assert(tag);
      expect(diagnostic.range).toEqual(serverRange);

      const valueCell = notebook.cellAt(1).document;
      const valueRange = new Range(0, 0, 0, 5);
      const valueUri = sourceMap.toServer(valueCell, valueRange).uri;
      yield* code.notebookChange(notebook.editCell(0, "_x = 123"));
      const updated = yield* waitForSync;
      // An ordinary edit only replaces the edited cell. Removing the last
      // tagged name also changes how reports for the other cell are read.
      expect(updated.toServer(valueCell, valueRange).uri).toBe(valueUri);
      expect(yield* session.resolveDocument(uri)).toEqual(Option.none());
      yield* code.notebookChange(notebook.editCell(0, "public = 1"));
      yield* waitForSync;
      expect(yield* session.resolveDocument(valueUri)).toEqual(Option.none());
      expect(sourceMap.isCurrent()).toBe(false);
      expect(sourceMap.toEditorRange(uri, diagnostic.range)).toEqual(range);
      const external = VsCodeTest.Uri.file(NodePath.join(root, "other.py"));
      const newName = "people" + tag;
      const change = {
        documentChanges: [
          {
            textDocument: { uri: external.toString(), version: null },
            edits: [{ range: diagnostic.range, newText: newName }],
          },
        ],
      };
      const edits = Edits.fromWorkspaceEdit(sourceMap, change);
      assert(edits);
      const [edit] = edits;
      expect(edit.uri.toString()).toBe(external.toString());
      expect(edit.range.start.character).toBe(diagnostic.range.start.character);
      expect(edit.newText).toBe("people");
      const rename = Edits.fromWorkspaceEdit(sourceMap, change, newName);
      expect(rename?.[0].newText).toBe(newName);
    }).pipe(Effect.scoped, Effect.provide(tyLayer));
  }),
  30_000,
);
