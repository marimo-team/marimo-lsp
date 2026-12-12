/**
 * Defines how the extension and a notebook renderer exchange data.
 *
 * @module
 *
 * VS Code passes each {@link OutputItem} to the renderer as JSON. The renderer
 * decodes the item before displaying it. Console entries arrive separately.
 *
 * For interactions, the renderer calls {@link Rpcs} over VS Code's message
 * channel. Each editor has its own connection. Editors showing the same
 * notebook share widget state.
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import * as Widgets from "../widgets/Messages.ts";

/** Identifies the renderer registered in the extension manifest. */
export const rendererId = "marimo-renderer";

/** Tells VS Code to send a JSON output item to the marimo renderer. */
export const mimeType = "application/vnd.marimo.ui+json";

/** The media and originating cell passed to marimo's output renderer. */
export const MediaItem = Schema.Struct({
  cell_id: Schemas.CellId,
  media: Schemas.Media,
});
export type MediaItem = typeof MediaItem.Type;

/**
 * Describes one interactive output or a list of related cells.
 *
 * A media item carries the ID of the cell that produced it. A related item
 * links to other cells involved in a failure or skipped execution. Both
 * forms use the host protocol's field names and values.
 */
export const OutputItem = Schema.Union([
  MediaItem,
  Schema.Struct({ related: Schema.Array(Schemas.Related) }),
]);
export type OutputItem = typeof OutputItem.Type;

/** Reports why the extension could not complete a renderer request. */
export class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("Renderer.RequestError", {
  message: Schema.String,
}) {}

const SetUIElementValues = Rpc.make("SetUIElementValues", {
  payload: Widgets.SetUIElementValues,
  error: RequestError,
});

const SendModelValue = Rpc.make("SendModelValue", {
  payload: Widgets.SendModelValue,
  error: RequestError,
});

/** Acknowledges submission. The result arrives on WatchWidgets with the same functionCallId. */
const InvokeFunction = Rpc.make("InvokeFunction", {
  payload: Widgets.InvokeFunction,
  error: RequestError,
});

/**
 * Replays the notebook's current widget state, then streams live events.
 *
 * Open one subscription per webview after initializing its widget registries.
 * A hidden editor resumes its existing stream when it becomes visible.
 * A new webview only receives function results and custom messages sent
 * after it connects.
 */
export const WatchWidgets = Rpc.make("WatchWidgets", {
  success: Widgets.WidgetEvent,
  stream: true,
});

/** Reveals a cell in the requesting editor if the cell still exists. */
export const NavigateToCell = Rpc.make("NavigateToCell", {
  payload: { cellId: Schemas.CellId },
  error: RequestError,
});

/**
 * Prompts the user to save an embedded image or an HTTPS image to a file.
 *
 * Canceling the dialog succeeds without reading the image or writing a file.
 */
export const SaveImage = Rpc.make("SaveImage", {
  payload: { src: Schema.NonEmptyString },
  error: RequestError,
});

/**
 * Returns a base64 data URI when the renderer cannot read an image locally.
 *
 * For HTTPS images the extension asks the user before fetching the image.
 * Declining access fails the request with {@link RequestError}.
 */
export const GetImageData = Rpc.make("GetImageData", {
  payload: { src: Schema.NonEmptyString },
  success: Schema.String,
  error: RequestError,
});

/** Groups the widget, navigation, and image operations served by the extension. */
export const Rpcs = RpcGroup.make(
  WatchWidgets,
  SetUIElementValues,
  SendModelValue,
  InvokeFunction,
  NavigateToCell,
  SaveImage,
  GetImageData,
);
