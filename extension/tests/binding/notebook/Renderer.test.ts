import { NodeServices } from "@effect/platform-node";
import * as Vitest from "@effect/vitest";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Layer, Option, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

import * as Host from "../../../src/binding/notebook/Host.ts";
import * as OpenNotebooks from "../../../src/binding/notebook/OpenNotebooks.ts";
import * as Renderer from "../../../src/binding/notebook/Renderer.ts";
import * as Kernel from "../../../src/host/notebook/Kernel.ts";
import * as ExtensionContext from "../../fake/ExtensionContext.ts";
import * as Fake from "../../fake/VsCode.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const rendererTests = (vscode = Fake.layer, http = FetchHttpClient.layer) =>
  EffectTest.make(
    Renderer.layer.pipe(
      Layer.provideMerge(
        OpenNotebooks.layer.pipe(Layer.provideMerge(Host.layerWithSessions)),
      ),
      Layer.provide([Kernel.layer, MarimoTools.layer]),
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
    const notebooks = yield* OpenNotebooks.Service;
    const model = yield* notebooks
      .observe(editor.notebook)
      .pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
    Vitest.expect(
      yield* call(split, "NavigateToCell", { cellId: model.cells[1].id }),
    ).toMatchObject({
      exit: { _tag: "Success" },
    });
    Vitest.expect(reveal).toHaveBeenCalledWith(new Fake.NotebookRange(1, 2), 1);
    yield* call(split, "NavigateToCell", { cellId: "removed" });
    Vitest.expect(reveal).toHaveBeenCalledOnce();
  }),
);

const saveTests = rendererTests(
  Fake.layerWith(
    {},
    {
      window: {
        showSaveDialog: (options) =>
          Effect.succeed(Option.fromNullishOr(options?.defaultUri)),
      },
    },
  ),
);

saveTests.effect(
  "writes the decoded image to the chosen location beside the notebook",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const editor = Fake.makeNotebookEditor("/test/notebook.py");
    yield* fake.openNotebook(editor.notebook);
    Vitest.expect(
      yield* call(editor, "SaveImage", {
        src: "data:image/svg+xml,%3Csvg%2F%3E",
      }),
    ).toMatchObject({ exit: { _tag: "Success" } });
    Vitest.expect(
      (yield* fake.snapshot).files.get(
        Fake.Uri.file("/test/image.svg").toString(),
      ),
    ).toBe("<svg/>");
  }),
);

it.effect(
  "treats a canceled Save As as success without reading or writing the image",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const editor = Fake.makeNotebookEditor("/test/notebook.py");
    yield* fake.openNotebook(editor.notebook);
    Vitest.expect(
      yield* call(editor, "SaveImage", {
        src: "data:image/png;base64,invalid!",
      }),
    ).toMatchObject({ exit: { _tag: "Success" } });
    Vitest.expect((yield* fake.snapshot).files.size).toBe(0);
  }),
);

const remoteTests = rendererTests(
  Fake.layer,
  FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
        const image =
          input instanceof URL &&
          input.href === "https://example.com/plot.png" &&
          init?.redirect === "error" &&
          init.credentials === "omit";
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": image ? "image/png" : "text/html" },
        });
      }),
    ),
  ),
);

remoteTests.effect(
  "returns a data URI only for an approved remote image",
  Effect.fn(function* () {
    const fake = yield* Fake.Service;
    const editor = Fake.makeNotebookEditor("/test/notebook.py");
    yield* fake.openNotebook(editor.notebook);
    const get = (src: string) => call(editor, "GetImageData", { src });
    const failure = { exit: { _tag: "Failure" } };
    Vitest.expect(yield* get("file:///test/notebook.py")).toMatchObject(
      failure,
    );
    Vitest.expect(
      yield* get("https://user:password@example.com/plot.png"),
    ).toMatchObject(failure);
    Vitest.expect(yield* get("data:image/png;base64,invalid!")).toMatchObject(
      failure,
    );
    Vitest.expect((yield* fake.snapshot).warningMessages).toHaveLength(0);
    Vitest.expect(yield* get("https://example.com/plot.png")).toMatchObject(
      failure,
    );
    yield* fake.selectWarningMessage("Allow");
    Vitest.expect(yield* get("https://example.com/index.html")).toMatchObject(
      failure,
    );
    yield* fake.selectWarningMessage("Allow");
    Vitest.expect(yield* get("https://example.com/plot.png")).toMatchObject({
      exit: { _tag: "Success", value: "data:image/png;base64,AQID" },
    });
  }),
);
