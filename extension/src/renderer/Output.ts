/**
 * Handles navigation and image actions for one VS Code output.
 *
 * @module
 */
import { Context, Effect, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import * as OutputEvents from "./OutputEvents.ts";
import * as Protocol from "./Protocol.ts";

/** Renders a stream of media items in the same element until the mount ends. */
export class RenderMedia extends Context.Service<
  RenderMedia,
  (
    element: HTMLDivElement,
    items: Stream.Stream<Protocol.MediaItem>,
  ) => Effect.Effect<void>
>()("@marimo/Output/RenderMedia") {}

const media = Mount.make(
  "Output.media",
  { args: Protocol.MediaItem },
  (element: HTMLDivElement, _, changes) =>
    RenderMedia.use((render) => render(element, changes)).pipe(
      Effect.as(Component.noop),
    ),
);

const Model = Schema.Struct({
  image: Schema.NullOr(OutputEvents.Image),
  copied: Schema.Boolean,
});

/** Describes user interactions and the results of asynchronous commands. */
export const Message = UiSchema.TaggedEnum({
  ShowToolbar: { image: OutputEvents.Image },
  HideToolbar: {},
  ClickedCopy: { src: Schema.String },
  ClickedSave: Protocol.SaveImage.payloadSchema.fields,
  CopyFinished: { src: Schema.String, copied: Schema.Boolean },
  FeedbackExpired: {},
  ClickedCell: Protocol.NavigateToCell.payloadSchema.fields,
});

export class Navigate extends Command.Service<Navigate>()(
  "@marimo/Output/Navigate",
  {
    args: Protocol.NavigateToCell.payloadSchema,
  },
) {}

export class Save extends Command.Service<Save>()("@marimo/Output/Save", {
  args: Protocol.SaveImage.payloadSchema,
}) {}

export class Copy extends Command.Service<Copy>()("@marimo/Output/Copy", {
  args: { src: Schema.String },
  success: Schema.Boolean,
}) {}

const listen = OutputEvents.listen().pipe(
  Mount.map((image) =>
    image ? Message.ShowToolbar({ image }) : Message.HideToolbar(),
  ),
);

const initial = { image: null, copied: false };

const Output = Html.component({
  name: "Output",
  props: Protocol.OutputItem,
  model: Model,
  message: Message,
});

const toolbar = Output.fragment(
  (h, image: typeof OutputEvents.Image.Type, copied: boolean) => {
    const icon = (d: string) =>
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
        .children(h.path.attr("d", d));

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

/** Renders the host output from props and keeps only toolbar state in the model. */
export const component = Output.make({
  init: () => initial,
  update: {
    ShowToolbar: ($, { image }) => ({
      image,
      copied: $.model.image?.src === image.src && $.model.copied,
    }),
    HideToolbar: () => initial,
    ClickedCell: ($, { cellId }) => $.run(Navigate.make({ cellId })),
    ClickedSave: ($, { src }) => $.run(Save.make({ src })),
    ClickedCopy: ($, { src }) =>
      $.run(
        Copy.make({ src }).pipe(
          Command.map((copied) => Message.CopyFinished({ src, copied })),
        ),
      ),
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
      .onMount(listen)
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
