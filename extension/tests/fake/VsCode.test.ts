import * as Vitest from "@effect/vitest";
import { Effect, Fiber, Option, Stream } from "effect";

import { commandId, defineCommand } from "../../src/commands.ts";
import { MarimoCommands } from "../../src/commands/MarimoCommands.ts";
import * as VsCode from "../../src/platform/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";
import * as VsCodeTest from "./VsCode.ts";

const it = EffectTest.make(VsCodeTest.layer);
const initialEditors = [
  VsCodeTest.makeNotebookEditor("/test/foo_mo.py"),
  VsCodeTest.makeNotebookEditor("/test/bar_mo.py"),
];
const initializedIt = EffectTest.make(
  VsCodeTest.layerWith({
    initialDocuments: initialEditors.map((editor) => editor.notebook),
  }),
);

// Tests for our VsCode test harness
Vitest.describe("VsCodeTest", () => {
  it.effect(
    "keeps text editor snapshots consistent when activation repeats",
    Effect.fn(function* () {
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;
      const editor = VsCodeTest.createTestTextEditor(
        VsCodeTest.createTestTextDocument("/test/a.py", "python", "x = 1"),
      );
      yield* test.setActiveTextEditor(Option.some(editor));
      yield* test.setActiveTextEditor(Option.some(editor));
      Vitest.expect(yield* code.window.getActiveTextEditor).toEqual(
        Option.some(editor),
      );
      Vitest.expect(yield* code.workspace.getTextDocuments).toEqual([
        editor.document,
      ]);
    }),
  );

  it.effect(
    "releases registrations when their scope closes",
    Effect.fn(function* () {
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* code.commands.register(
            defineCommand(
              MarimoCommands.openAsMarimoNotebook,
              (_resource?) => Effect.void,
            ),
          );
          yield* code.notebooks.registerController({
            id: "controller",
            notebookType: "test",
            label: "Test",
            description: "",
            supportedLanguages: [],
            execute: () => Effect.void,
            interrupt: () => Effect.void,
            onSelected: () => Effect.void,
          });
          yield* code.workspace.registerNotebookSerializer("test", {
            deserialize: () => Effect.succeed(new code.NotebookData([])),
            serialize: () => Effect.succeed(new Uint8Array()),
          });
          const snapshot = yield* test.snapshot;
          Vitest.expect(snapshot.commands).toEqual([
            commandId(MarimoCommands.openAsMarimoNotebook),
          ]);
          Vitest.expect(snapshot.controllers).toEqual(["controller"]);
          Vitest.expect(snapshot.serializers).toEqual(["test"]);
        }),
      );
      const snapshot = yield* test.snapshot;
      Vitest.expect([
        snapshot.commands,
        snapshot.controllers,
        snapshot.serializers,
      ]).toEqual([[], [], []]);
    }),
  );

  it.effect(
    "buffers incoming renderer messages and delivers replies",
    Effect.fn(function* () {
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;
      const editor = VsCodeTest.makeNotebookEditor("/test/renderer.py");
      const channel = yield* code.notebooks.createRendererMessaging("test");
      const messages = yield* channel.subscribeMessages;
      const request = { _tag: "Ping" };
      yield* test.rendererMessaging.send(editor, request);
      Vitest.expect(yield* Stream.runHead(messages)).toEqual(
        Option.some({ editor, message: request }),
      );
      const reply = { _tag: "Pong" };
      yield* channel.postMessage(reply, editor);
      Vitest.expect(yield* test.rendererMessaging.receive).toEqual({
        editor,
        message: reply,
      });
    }),
  );

  it.effect(
    "defaults to None active editor",
    Effect.fn(function* () {
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;
      const editor = yield* code.window.getActiveNotebookEditor;

      Vitest.assert.strictEqual(editor._tag, "None");
      Vitest.expect((yield* test.snapshot).activeNotebookUri).toEqual(
        Option.none(),
      );
    }),
  );

  initializedIt.effect(
    "supports initializing with notebook documents",
    Effect.fn(function* () {
      const code = yield* VsCode.Service;
      const documents = (yield* code.workspace.getNotebookDocuments)
        .map((doc) => doc.uri.toString())
        .toSorted();

      Vitest.expect(documents).toMatchInlineSnapshot(`
        [
          "file:///test/bar_mo.py",
          "file:///test/foo_mo.py",
        ]
      `);
    }),
  );

  it.effect(
    "records window messages",
    Effect.fn(function* () {
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;

      yield* test.selectInformationMessage("Open");
      const selected = yield* code.window.showInformationMessage("Saved", {
        items: ["Dismiss", "Open"],
      });
      yield* code.window.showWarningMessage("Missing notebook");
      yield* code.window.showErrorMessage("Save failed");

      Vitest.expect(selected).toEqual(Option.some("Open"));
      const snapshot = yield* test.snapshot;
      Vitest.expect(snapshot.informationMessages).toEqual(["Saved"]);
      Vitest.expect(snapshot.warningMessages).toEqual(["Missing notebook"]);
      Vitest.expect(snapshot.errorMessages).toEqual(["Save failed"]);
    }),
  );

  it.effect(
    "keeps notebook lifecycle events and the document snapshot consistent",
    Effect.fn(function* () {
      const editor = VsCodeTest.makeNotebookEditor("/test/foo_mo.py");
      const vscode = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;

      // Open before subscribing: the document must still appear in the
      // lifecycle snapshot instead of being lost between independent stores.
      yield* vscode.openNotebook(editor.notebook);
      const lifecycle = yield* code.workspace.subscribeNotebookLifecycle;
      const opened = yield* Stream.runHead(lifecycle);
      Vitest.expect(Option.map(opened, (event) => event.type)).toEqual(
        Option.some("opened"),
      );
      Vitest.expect(yield* code.workspace.getNotebookDocuments).toContain(
        editor.notebook,
      );

      const closeLifecycle = yield* code.workspace.subscribeNotebookLifecycle;
      const closedFiber = yield* closeLifecycle.pipe(
        Stream.filter((event) => event.type === "closed"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* vscode.closeNotebook(editor.notebook);
      const closed = yield* Fiber.join(closedFiber);
      Vitest.expect(Option.map(closed, (event) => event.document)).toEqual(
        Option.some(editor.notebook),
      );
      Vitest.expect(yield* code.workspace.getNotebookDocuments).not.toContain(
        editor.notebook,
      );
    }),
  );

  it.effect(
    "supports setting notebook editor",
    Effect.fn(function* () {
      const editor = VsCodeTest.makeNotebookEditor("/test/foo_mo.py");
      const vscode = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;

      yield* vscode.openNotebook(editor.notebook);
      yield* vscode.setActiveNotebookEditor(Option.some(editor));
      const activeEditor = yield* code.window.getActiveNotebookEditor;

      Vitest.assert(activeEditor._tag === "Some");
      Vitest.expect(editor).toBe(activeEditor.value);
    }),
  );

  it.effect(
    "keeps active and visible notebook state consistent across repeated activation and close",
    Effect.fn(function* () {
      const editor = VsCodeTest.makeNotebookEditor("/test/active.py");
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;
      yield* test.openNotebook(editor.notebook);
      yield* test.setActiveNotebookEditor(Option.some(editor));
      yield* test.setActiveNotebookEditor(Option.some(editor));
      Vitest.expect(yield* code.window.getVisibleNotebookEditors).toEqual([
        editor,
      ]);

      const lifecycle = yield* code.workspace.subscribeNotebookLifecycle;
      const closed = yield* lifecycle.pipe(
        Stream.filter((event) => event.type === "closed"),
        Stream.mapEffect(() => test.snapshot),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* test.closeNotebook(editor.notebook);
      const snapshot = Option.getOrThrow(yield* Fiber.join(closed));
      Vitest.expect(snapshot.activeNotebookUri).toEqual(Option.none());
      Vitest.expect(snapshot.visibleNotebookUris).toEqual([]);
      Vitest.expect(snapshot.openNotebookUris).toEqual([]);
      Vitest.expect(editor.notebook.isClosed).toBe(true);
    }),
  );

  it.effect(
    "keeps the replacement editor active when an old document closes at the same URI",
    Effect.fn(function* () {
      const old = VsCodeTest.makeNotebookEditor("/test/reopened.py");
      const replacement = VsCodeTest.makeNotebookEditor("/test/reopened.py");
      const test = yield* VsCodeTest.Service;
      const code = yield* VsCode.Service;
      yield* test.openNotebook(old.notebook);
      yield* test.setActiveNotebookEditor(Option.some(old));
      yield* test.openNotebook(replacement.notebook);
      yield* test.setActiveNotebookEditor(Option.some(replacement));
      yield* test.closeNotebook(old.notebook);

      Vitest.expect(yield* code.window.getActiveNotebookEditor).toEqual(
        Option.some(replacement),
      );
      Vitest.expect(yield* code.window.getVisibleNotebookEditors).toEqual([
        replacement,
      ]);
      Vitest.expect(yield* code.workspace.getNotebookDocuments).toEqual([
        replacement.notebook,
      ]);
      Vitest.expect(replacement.notebook.isClosed).toBe(false);
    }),
  );
});
