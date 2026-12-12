import { NodeServices } from "@effect/platform-node";
import * as Vitest from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";

import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Renderer from "../../../src/binding/notebook/Renderer.ts";
import * as ExtensionContext from "../../fake/ExtensionContext.ts";
import * as Fake from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const rendererTests = (vscode = Fake.layer, http = FetchHttpClient.layer) =>
  EffectTest.make(
    Renderer.layer.pipe(
      Layer.provide(OpenNotebooks.layer),
      Layer.provideMerge(vscode),
      Layer.provide([NodeServices.layer, http, ExtensionContext.layer]),
    ),
  );
const it = rendererTests();

const widgetEdit = (id: string) => ({
  _tag: "Request",
  id,
  tag: "SetUIElementValues",
  headers: [],
  payload: { objectIds: ["table"], values: [[0]] },
});

it.effect(
  "ignores malformed messages and replies only to the sending editor",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const { send, receive } = fake.rendererMessaging;
    const first = Fake.makeNotebookEditor("/test/notebook.py");
    const split = Fake.createTestNotebookEditor(first.notebook);
    yield* fake.openNotebook(first.notebook);
    yield* send(first, null);
    yield* send(first, { _tag: "Request", tag: "WatchWidgets" });
    yield* send(first, { ...widgetEdit("invalid"), headers: [1] });
    yield* send(split, widgetEdit("edit"));
    const reply = yield* receive;
    Vitest.expect(reply.editor).toBe(split);
    Vitest.expect(reply.message).toMatchObject({
      _tag: "Exit",
      requestId: "edit",
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "Renderer.RequestError" } }],
      },
    });
  }),
);

it.effect(
  "keeps the new widget subscription when the old webview disconnects",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const { send, receive } = fake.rendererMessaging;
    const editor = Fake.makeNotebookEditor("/test/notebook.py");
    yield* fake.openNotebook(editor.notebook);
    const subscribe = (id: string) =>
      send(editor, {
        _tag: "Request",
        tag: "WatchWidgets",
        payload: null,
        id,
        headers: [],
      });
    // The edit reply confirms the server has processed the subscription.
    yield* subscribe("old");
    yield* send(editor, widgetEdit("first"));
    Vitest.expect((yield* receive).message).toMatchObject({
      requestId: "first",
    });
    yield* subscribe("new");
    Vitest.expect((yield* receive).message).toMatchObject({
      _tag: "Exit",
      requestId: "old",
    });
    yield* send(editor, { _tag: "Interrupt", requestId: "old" });
    yield* send(editor, widgetEdit("second"));
    Vitest.expect((yield* receive).message).toMatchObject({
      requestId: "second",
    });
    yield* fake.closeNotebook(editor.notebook);
    Vitest.expect((yield* receive).message).toMatchObject({
      _tag: "Exit",
      requestId: "new",
    });
  }),
);

const call = Effect.fnUntraced(function* (
  editor: ReturnType<typeof Fake.makeNotebookEditor>,
  tag: string,
  payload: unknown,
) {
  const { send, receive } = (yield* Fake.Service).rendererMessaging;
  yield* send(editor, { _tag: "Request", tag, id: tag, headers: [], payload });
  const reply = yield* receive;
  Vitest.expect(reply.editor).toBe(editor);
  Vitest.expect(reply.message).toMatchObject({ _tag: "Exit", requestId: tag });
  return reply.message;
});

it.effect(
  "reveals a cell in the requesting editor even when another split is active",
  Effect.fn(function* () {
    const cell = new Fake.NotebookCellData(2, "x = 1", "python");
    cell.metadata = { id: "target" };
    const editor = Fake.makeNotebookEditor("/test/notebook.py", {
      data: new Fake.NotebookData([
        new Fake.NotebookCellData(2, "", "python"),
        cell,
      ]),
    });
    const split = Fake.createTestNotebookEditor(editor.notebook);
    const reveal = Vitest.vi.spyOn(split, "revealRange");
    const fake = yield* Fake.Service;
    yield* fake.openNotebook(editor.notebook);
    yield* fake.setActiveNotebookEditor(Option.some(editor));
    Vitest.expect(
      yield* call(split, "NavigateToCell", { cellId: "target" }),
    ).toMatchObject({
      exit: { _tag: "Success" },
    });
    Vitest.expect(reveal).toHaveBeenCalledWith(new Fake.NotebookRange(1, 2), 1);
    yield* call(split, "NavigateToCell", { cellId: "removed" });
    Vitest.expect(reveal).toHaveBeenCalledOnce();
  }),
);
