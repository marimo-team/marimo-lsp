/**
 * Handles keyboard, click, and hover events inside notebook outputs.
 *
 * @module
 */
import { Effect, Queue, Schema, Stream } from "effect";
import { Mount } from "effect/ui";

/** The image URL and toolbar position relative to the output. */
export const HoveredImage = Schema.Struct({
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

/**
 * Reports the hovered image and its toolbar position, or null on leave.
 *
 * Listen on the output so events from widget shadow roots reach the same
 * handlers. Unmounting the output removes all listeners.
 */
export const listen = Mount.makeStream(
  "Output.listen",
  {},
  (element: HTMLDivElement) =>
    Stream.callback<typeof HoveredImage.Type | null>((queue) =>
      Effect.map(Effect.abortSignal, (signal) => {
        element.addEventListener("keydown", stopTypingPropagation, { signal });
        element.addEventListener("keyup", stopTypingPropagation, { signal });

        // A marimo error dialog would cover the entire webview (#764).
        // The banner can be inside a shadow root, so inspect the event path.
        element.addEventListener(
          "click",
          (event) => {
            const onBanner = event
              .composedPath()
              .some(
                (node) =>
                  node instanceof Element &&
                  node.matches(".cursor-pointer.shadow-error"),
              );
            if (onBanner) {
              event.stopPropagation();
            }
          },
          { capture: true, signal },
        );

        element.addEventListener(
          "mouseover",
          (event) => {
            const image = event.target;
            if (!(image instanceof HTMLImageElement)) {
              return;
            }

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
