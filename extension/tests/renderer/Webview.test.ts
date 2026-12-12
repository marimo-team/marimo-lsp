/**
 * @vitest-environment happy-dom
 */
import * as Vitest from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";

import * as Webview from "../../src/renderer/Webview.ts";
import * as Renderer from "../fake/Renderer.ts";
import * as EffectTest from "../lib/EffectTest.ts";

const it = EffectTest.make(Renderer.layer);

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
    const { client, receive } = yield* Renderer.Service;
    const element = document.createElement("div");
    yield* Effect.gen(function* () {
      const view = yield* webview;
      void view.renderOutputItem(
        item("one", {
          related: [{ cell_id: "two", range: null, message: "See definition" }],
        }),
        element,
      );

      // An invalid update must leave the previous output usable.
      Vitest.expect(() =>
        view.renderOutputItem(
          item("one", { cell_id: "one", media: null }),
          element,
        ),
      ).toThrow(Schema.SchemaError);
      const link = element.querySelector("button");
      Vitest.expect(link?.textContent).toBe("See definition");
      link?.click();
      Vitest.expect(yield* receive).toMatchObject({
        tag: "NavigateToCell",
        payload: { cellId: "two" },
      });

      const html =
        '<marimo-input></marimo-input><img src="data:image/png;base64,AQID">';
      yield* Effect.promise(() =>
        view.renderOutputItem(mediaItem("one", html), element),
      );

      // Typing stays in the widget. Shortcuts still reach the notebook editor.
      const widget = element.querySelector("marimo-input");
      const input = document.createElement("input");
      widget?.attachShadow({ mode: "open" }).append(input);
      let shortcuts = 0;
      const notebook = document.createElement("div");
      notebook.append(element);
      notebook.addEventListener("keydown", () => {
        shortcuts++;
      });
      const key = { key: "a", bubbles: true, composed: true };
      input.dispatchEvent(new KeyboardEvent("keydown", key));
      Vitest.expect(shortcuts).toBe(0);
      input.dispatchEvent(
        new KeyboardEvent("keydown", { ...key, ctrlKey: true }),
      );
      Vitest.expect(shortcuts).toBe(1);

      const image = element.querySelector("img");
      image?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      yield* Effect.yieldNow;
      const save = element.querySelector<HTMLButtonElement>(
        'button[title="Save image"]',
      );
      Vitest.expect(save).not.toBeNull();
      save?.click();
      Vitest.expect(yield* receive).toMatchObject({
        tag: "SaveImage",
        payload: { src: image?.src },
      });
    }).pipe(Effect.scoped, Effect.provide(client));
    Vitest.expect(element.childElementCount).toBe(0);
  }),
);

it.effect(
  "updates an existing mount before measurement and releases each output independently",
  Effect.fn(function* () {
    const { client } = yield* Renderer.Service;
    const first = document.createElement("div");
    const second = document.createElement("div");
    const moved = document.createElement("div");

    yield* Effect.gen(function* () {
      const view = yield* webview;
      void view.renderOutputItem(mediaItem("a", "first"), first);
      void view.renderOutputItem(mediaItem("b", "second"), second);
      Vitest.expect(first.textContent).toBe("first");
      const node = first.firstElementChild;
      yield* Effect.promise(async () => {
        await view.renderOutputItem(mediaItem("a", "updated"), first);
        Vitest.expect(first.textContent).toBe("updated");
      });
      Vitest.expect(first.firstElementChild).toBe(node);

      void view.renderOutputItem(mediaItem("a", "moved"), moved);
      Vitest.expect(first.childElementCount).toBe(0);
      Vitest.expect(moved.textContent).toBe("moved");
      view.disposeOutputItem("a");
      Vitest.expect(moved.childElementCount).toBe(0);
      Vitest.expect(second.textContent).toBe("second");
      view.disposeOutputItem(undefined);
      Vitest.expect(second.childElementCount).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(client));
  }),
);
