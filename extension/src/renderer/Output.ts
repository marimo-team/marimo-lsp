/**
 * Handles navigation and image actions for one VS Code output.
 *
 * @module
 */
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import * as OutputEvents from "./OutputEvents.ts";
import * as Protocol from "./Protocol.ts";

/** Renders the current media item and subsequent updates until the element unmounts. */
export type RenderMedia = (
  element: HTMLDivElement,
  items: Stream.Stream<Protocol.MediaItem>,
) => Effect.Effect<void>;

const Model = Schema.Struct({
  image: Schema.NullOr(OutputEvents.HoveredImage),
  copied: Schema.Boolean,
});

/** Events and command results that update one output's toolbar or follow a cell link. */
export const Message = UiSchema.TaggedEnum({
  ShowToolbar: { image: OutputEvents.HoveredImage },
  HideToolbar: {},
  ClickedCopy: { src: Schema.String },
  ClickedSave: Protocol.SaveImage.payloadSchema.fields,
  CopyFinished: { src: Schema.String, copied: Schema.Boolean },
  FeedbackExpired: {},
  ClickedCell: Protocol.NavigateToCell.payloadSchema.fields,
});

/** Reveals a related cell in the current notebook editor. */
export class NavigateToCell extends Command.Service<NavigateToCell>()(
  "@marimo/Output/NavigateToCell",
  { args: Protocol.NavigateToCell.payloadSchema },
) {}

/** Prompts the user to save an image in its original format. */
export class SaveImage extends Command.Service<SaveImage>()(
  "@marimo/Output/SaveImage",
  { args: Protocol.SaveImage.payloadSchema },
) {}

/** Copies the image or its URL and reports whether the clipboard write succeeded. */
export class CopyImage extends Command.Service<CopyImage>()(
  "@marimo/Output/CopyImage",
  { args: { src: Schema.String }, success: Schema.Boolean },
) {}

const events = OutputEvents.listen().pipe(
  Mount.map((image) =>
    image ? Message.ShowToolbar({ image }) : Message.HideToolbar(),
  ),
);

const initialModel = { image: null, copied: false };

const output = Html.component({
  name: "Output",
  props: Protocol.OutputItem,
  model: Model,
  message: Message,
});

const toolbar = output.fragment(
  (h, image: typeof OutputEvents.HoveredImage.Type, copied: boolean) => {
    const icon = (path: string) =>
      h.svg
        .attrs({
          width: "16",
          height: "16",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "aria-hidden": "true",
        })
        .children(h.path.attr("d", path));

    return h.div
      .class("image-toolbar")
      .style({ top: `${image.top}px`, right: `${image.right}px` })
      .children(
        h.button
          .attrs({ type: "button", title: "Copy image to clipboard" })
          .on("click", Message.ClickedCopy({ src: image.src }))
          .children(
            icon(
              copied
                ? "M20 6 9 17 4 12"
                : "M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1",
            ),
          ),
        h.button
          .attrs({ type: "button", title: "Save image" })
          .on("click", Message.ClickedSave({ src: image.src }))
          .children(
            icon(
              "M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3",
            ),
          ),
      );
  },
);

/**
 * Creates the component shared by all output mounts in a webview.
 *
 * VS Code supplies the content as props. Each mount keeps its own hover and
 * copy feedback state. Only media outputs call `renderMedia`.
 */
export function make(renderMedia: RenderMedia) {
  const media = Mount.make(
    "Output.media",
    { args: Protocol.MediaItem },
    (element: HTMLDivElement, _, items) =>
      Effect.as(renderMedia(element, items), Component.noop),
  );

  return output.make({
    init: () => initialModel,
    update: {
      ShowToolbar: ($, { image }) => ({
        image,
        copied: $.model.image?.src === image.src && $.model.copied,
      }),
      HideToolbar: () => initialModel,
      ClickedCell: ($, { cellId }) => $.run(NavigateToCell.make({ cellId })),
      ClickedSave: ($, { src }) => $.run(SaveImage.make({ src })),
      ClickedCopy: ($, { src }) =>
        $.run(
          CopyImage.make({ src }).pipe(
            Command.map((copied) => Message.CopyFinished({ src, copied })),
          ),
        ),
      // The pointer may have moved to a different image while the copy was pending.
      CopyFinished: ($, { src, copied }) =>
        $.model.image?.src === src ? { ...$.model, copied } : $.model,
      FeedbackExpired: ($) => ({ ...$.model, copied: false }),
    },
    subscriptions: ({ model }) => [
      model.copied &&
        Subscription.make(
          "copy-feedback",
          Stream.fromEffect(
            Effect.as(Effect.sleep("1500 millis"), Message.FeedbackExpired()),
          ),
        ),
    ],
    view: (h, model) =>
      h.div
        .class("marimo-cell-output", "p-4", "pb-8")
        .attr("data-vscode-output-container", "true")
        .onMount(events)
        .children(
          "related" in h.props
            ? h.props.related.map((cell) =>
                h.div.key(cell.cell_id).children(
                  h.button
                    .class("text-link", "underline")
                    .attr("type", "button")
                    .on("click", Message.ClickedCell({ cellId: cell.cell_id }))
                    .children(cell.message || "Go to related cell"),
                ),
              )
            : h.div.onMount(media(h.props)),
          model.image && toolbar(h, model.image, model.copied),
        ),
  });
}
