/**
 * @vitest-environment happy-dom
 */
import * as Vitest from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";

import * as Webview from "../../src/renderer/Webview.ts";
import * as Renderer from "../fake/Renderer.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const client = Layer.unwrap(
  Renderer.Service.useSync((renderer) => renderer.client),
);
const it = EffectTest.make(client.pipe(Layer.provideMerge(Renderer.layer)));

const webview = Webview.make((element, items) =>
  Stream.runForEach(items, ({ media }) =>
    Effect.sync(() => {
      element.innerHTML = media.data;
    }),
  ),
);

const item = (id: string, json: unknown) => ({
  id,
  json: () => json,
});

const mediaItem = (id: string, data: string) =>
  item(id, {
    cell_id: "cell",
    media: { mimetype: "text/html", data },
  });

it.effect(
  "dispatches related-cell and image clicks and unmounts outputs on close",
  Effect.fn(function* () {
    const { receive } = yield* Renderer.Service;
    const element = document.createElement("div");
    yield* Effect.gen(function* () {
      const view = yield* webview;
      void view.renderOutputItem(
        item("one", {
          related: [{ cell_id: "two", range: null, message: "See definition" }],
        }),
        element,
      );

      // A failed move to another element must leave the original link usable.
      Vitest.expect(() =>
        view.renderOutputItem(item("one", null), document.createElement("div")),
      ).toThrow();
      const link = element.querySelector("button");
      Vitest.assert(link);
      Vitest.expect(link.textContent).toBe("See definition");
      link.click();
      Vitest.expect(yield* receive).toMatchObject({
        tag: "NavigateToCell",
        payload: { cellId: "two" },
      });

      const html = '<img src="data:image/png;base64,AQID">';
      yield* Effect.promise(() =>
        view.renderOutputItem(mediaItem("one", html), element),
      );

      const image = element.querySelector("img");
      Vitest.assert(image);
      image.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      yield* Effect.yieldNow;
      const save = element.querySelector<HTMLButtonElement>(
        'button[title="Save image"]',
      );
      Vitest.assert(save);
      save.click();
      Vitest.expect(yield* receive).toMatchObject({
        tag: "SaveImage",
        payload: { src: image.src },
      });
    }).pipe(Effect.scoped);
    Vitest.expect(element.childElementCount).toBe(0);
  }),
);

it.effect(
  "keeps typing inside widgets and blocks only error banner clicks",
  Effect.fn(function* () {
    const view = yield* webview;
    const element = document.createElement("div");
    void view.renderOutputItem(
      mediaItem("one", "<marimo-input></marimo-input>"),
      element,
    );
    const widget = element.querySelector("marimo-input");
    Vitest.assert(widget);
    const shadow = widget.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<input><button class="cursor-pointer shadow-error"><span>Error</span></button>';
    const input = shadow.querySelector("input");
    const button = shadow.querySelector("button");
    const label = shadow.querySelector("span");
    Vitest.assert(input && button && label);

    const shortcuts: string[] = [];
    element.addEventListener("keydown", (event) => shortcuts.push(event.key));
    const options = { bubbles: true, composed: true };
    input.dispatchEvent(new KeyboardEvent("keydown", { ...options, key: "a" }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { ...options, key: "v", ctrlKey: true }),
    );
    Vitest.expect(shortcuts).toEqual(["v"]);

    let clicks = 0;
    button.addEventListener("click", () => {
      clicks++;
    });
    label.click();
    Vitest.expect(clicks).toBe(0);
    button.classList.remove("shadow-error");
    label.click();
    Vitest.expect(clicks).toBe(1);
  }),
);

it.effect(
  "preserves edits on replay, updates before measurement and disposes outputs independently",
  Effect.fn(function* () {
    const first = document.createElement("div");
    const second = document.createElement("div");
    const moved = document.createElement("div");

    const view = yield* webview;
    const field = mediaItem("a", "<input>");
    void view.renderOutputItem(field, first);
    void view.renderOutputItem(mediaItem("b", "second"), second);
    const input = first.querySelector("input");
    Vitest.assert(input);
    input.value = "draft";
    yield* Effect.promise(() => view.renderOutputItem(field, first));
    Vitest.expect(first.querySelector("input")?.value).toBe("draft");

    yield* Effect.promise(async () => {
      await view.renderOutputItem(mediaItem("a", "updated"), first);
      Vitest.expect(first.textContent).toBe("updated");
    });

    void view.renderOutputItem(mediaItem("a", "moved"), moved);
    Vitest.expect(first.childElementCount).toBe(0);
    Vitest.expect(moved.textContent).toBe("moved");
    view.disposeOutputItem("a");
    Vitest.expect(moved.childElementCount).toBe(0);
    Vitest.expect(second.textContent).toBe("second");
    view.disposeOutputItem(undefined);
    Vitest.expect(second.childElementCount).toBe(0);
  }),
);
