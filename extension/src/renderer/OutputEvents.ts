/**
 * Translates native output events into toolbar positions and handles VS Code shortcuts.
 *
 * @module
 */
import { Effect, Queue, Schema, Stream } from "effect";
import { Mount } from "effect/ui";

import { suppressEmbeddedErrorDialog } from "./suppressEmbeddedErrorDialog.ts";

/** The image URL and toolbar position relative to the output. */
export const Image = Schema.Struct({
  src: Schema.String,
  top: Schema.Number,
  right: Schema.Number,
});

// VS Code binds single letters to notebook commands. Keep typing inside
// the widget while allowing shortcuts such as paste. AltGr can produce
// text even when the browser reports that Ctrl is pressed.
function stopTypingPropagation(event: KeyboardEvent) {
  if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) {
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.getModifierState("AltGraph")) {
    return;
  }

  if (
    event
      .composedPath()
      .some(
        (node) =>
          node instanceof HTMLElement &&
          (node.isContentEditable ||
            node.matches("input, textarea, select, .cm-editor") ||
            node.tagName.startsWith("MARIMO-")),
      )
  ) {
    event.stopPropagation();
  }
}

// Native events expose the shadow DOM path and the image's position.
// Only the values needed to draw the toolbar enter the model.
export const listen = Mount.makeStream(
  "Output.listen",
  {},
  (element: HTMLDivElement) =>
    Stream.callback<typeof Image.Type | null>((queue) =>
      Effect.gen(function* () {
        const signal = yield* Effect.abortSignal;
        element.addEventListener("keydown", stopTypingPropagation, { signal });
        element.addEventListener("keyup", stopTypingPropagation, { signal });
        element.addEventListener("click", suppressEmbeddedErrorDialog, {
          capture: true,
          signal,
        });

        element.addEventListener(
          "mouseover",
          (event) => {
            if (!(event.target instanceof HTMLImageElement)) {
              return;
            }

            const image = event.target;
            const rect = image.getBoundingClientRect();
            const parent = element.getBoundingClientRect();
            Queue.offerUnsafe(queue, {
              src: image.src,
              top: rect.top - parent.top + 4,
              right: parent.right - rect.right + 4,
            });
          },
          { signal },
        );

        const isImageOrToolbar = (node: EventTarget | null) =>
          node instanceof Element &&
          element.contains(node) &&
          node.closest("img, .image-toolbar");

        element.addEventListener(
          "mouseout",
          (event) => {
            if (
              isImageOrToolbar(event.target) &&
              !isImageOrToolbar(event.relatedTarget)
            ) {
              Queue.offerUnsafe(queue, null);
            }
          },
          { signal },
        );
      }),
    ),
);
