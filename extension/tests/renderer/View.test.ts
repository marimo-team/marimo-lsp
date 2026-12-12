/**
 * @vitest-environment happy-dom
 */
import * as Vitest from "@effect/vitest";
import { Effect, Schema } from "effect";
import { act } from "react";
import { vi } from "vite-plus/test";

import * as Protocol from "../../src/renderer/Protocol.ts";
import * as View from "../../src/renderer/View.tsx";
import * as Renderer from "../fake/Renderer.ts";
import * as EffectTest from "../lib/EffectTest.ts";

vi.mock(
  "../../src/renderer/marimo-frontend-untyped.js",
  () => import("../fake/MarimoFrontend.ts"),
);

EffectTest.make(Renderer.layer).effect(
  "dispatches related-cell and image clicks and unmounts outputs on close",
  Effect.fn(function* () {
    const { client, receive } = yield* Renderer.Service;
    const element = document.createElement("div");
    yield* Effect.gen(function* () {
      const view = yield* View.make;
      const data = {
        id: "one",
        mime: Protocol.mimeType,
        metadata: {},
        text: () => "",
        data: () => new Uint8Array(),
        blob: () => new Blob(),
      };
      Vitest.expect(() =>
        view.renderOutputItem(
          { ...data, json: () => ({ cell_id: "one", media: null }) },
          element,
        ),
      ).toThrow(Schema.SchemaError);
      view.renderOutputItem(
        {
          ...data,
          json: () => ({
            related: [
              { cell_id: "two", range: null, message: "See definition" },
            ],
          }),
        },
        element,
      );
      const link = element.querySelector("button");
      Vitest.expect(link?.textContent).toBe("See definition");
      link?.click();
      Vitest.expect(yield* receive).toMatchObject({
        tag: "NavigateToCell",
        payload: { cellId: "two" },
      });

      view.renderOutputItem(
        {
          ...data,
          json: () => ({
            cell_id: "one",
            media: {
              mimetype: "text/html",
              data: '<marimo-input /><img src="data:image/png;base64,AQID">',
            },
          }),
        },
        element,
      );
      // Typing stays in the widget. Shortcuts still reach the notebook editor.
      const widget = document.createElement("marimo-input");
      const input = document.createElement("input");
      widget.attachShadow({ mode: "open" }).append(input);
      element.querySelector(".marimo-cell-output")?.append(widget);
      const shortcut = vi.fn();
      const notebook = document.createElement("div");
      notebook.append(element);
      notebook.addEventListener("keydown", shortcut);
      const key = { key: "a", bubbles: true, composed: true };
      input.dispatchEvent(new KeyboardEvent("keydown", key));
      Vitest.expect(shortcut).not.toHaveBeenCalled();
      input.dispatchEvent(
        new KeyboardEvent("keydown", { ...key, ctrlKey: true }),
      );
      Vitest.expect(shortcut).toHaveBeenCalledOnce();

      const image = element.querySelector("img");
      act(() => {
        image?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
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
