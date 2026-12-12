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

/** Identifies the renderer registered in the extension manifest. */
export const rendererId = "marimo-renderer";

/** Tells VS Code to send a JSON output item to the marimo renderer. */
export const mimeType = "application/vnd.marimo.ui+json";

/**
 * Describes one interactive output or a list of related cells.
 *
 * A media item carries the ID of the cell that produced it. A related item
 * links to other cells involved in a failure or skipped execution. Both
 * forms use the host protocol's field names and values.
 */
export const OutputItem = Schema.Union([
  Schema.Struct({ cell_id: Schemas.CellId, media: Schemas.Media }),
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

/**
 * Updates UI elements in the notebook shared by the open editors.
 *
 * Pair each element ID in `objectIds` with the value at the same index in
 * `values`. Send both arrays in the same order and with the same length.
 */
export const SetUIElementValues = Rpc.make("SetUIElementValues", {
  payload: {
    objectIds: Schema.Array(Schema.String),
    values: Schema.Array(Schema.Unknown),
  },
  error: RequestError,
});

/**
 * Sends a change from a widget to its model in the kernel.
 *
 * An `update` changes the listed model properties. Each path in `bufferPaths`
 * locates the corresponding binary value in `state`. A `custom` message
 * passes `content` to the widget's Python handler.
 */
export const SendModelValue = Rpc.make("SendModelValue", {
  payload: {
    modelId: Schema.String,
    message: Schema.Union([
      Schema.Struct({
        method: Schema.Literal("update"),
        state: Schema.Record(Schema.String, Schema.Unknown),
        bufferPaths: Schema.Array(
          Schema.Array(Schema.Union([Schema.String, Schema.Int])),
        ),
      }),
      Schema.Struct({
        method: Schema.Literal("custom"),
        content: Schema.Unknown,
      }),
    ]),
    /** Binary values encoded as base64 strings. */
    buffers: Schema.Array(Schema.String),
    /** A unique ID that lets marimo ignore a duplicate request. */
    token: Schema.optionalKey(Schema.String),
  },
  error: RequestError,
});

/**
 * Calls a Python function registered by a UI element, such as a table's data loader.
 *
 * Read the result through {@link WatchWidgets}. A successful
 * reply confirms submission. Match the later `FunctionResult` event to
 * the call by its `functionCallId`.
 */
export const InvokeFunction = Rpc.make("InvokeFunction", {
  payload: {
    functionCallId: Schema.String,
    /** The ID of the UI element that registered the function. */
    namespace: Schema.String,
    functionName: Schema.String,
    args: Schema.Record(Schema.String, Schema.Unknown),
  },
  error: RequestError,
});

// The path at index i locates the decoded bytes of buffers[i] within state.
const modelState = {
  modelId: Schema.String,
  state: Schema.Record(Schema.String, Schema.Unknown),
  bufferPaths: Schema.Array(
    Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  ),
  buffers: Schema.Array(Schema.String),
  /** The widget's JavaScript module, when the kernel provides one. */
  module: Schema.optional(
    Schema.NullOr(Schema.Struct({ hash: Schema.String, url: Schema.String })),
  ),
};

/** Describes one change or function result delivered by {@link WatchWidgets}. */
export const WidgetEvent = Schema.TaggedUnion({
  /** A widget model was created with its full state. */
  ModelOpened: modelState,
  /** Only the listed model properties have changed. */
  ModelUpdated: modelState,
  /** The renderer can release the model and its views. */
  ModelClosed: { modelId: Schema.String },
  /** A custom message from the kernel to a widget model. */
  ModelMessage: {
    modelId: Schema.String,
    content: Schema.Unknown,
    buffers: Schema.Array(Schema.String),
  },
  /** A UI element has a new value. */
  ElementValueChanged: { elementId: Schema.String, value: Schema.Unknown },
  /** A message from the kernel to a UI element's frontend code. */
  ElementMessage: {
    elementId: Schema.String,
    message: Schema.Record(Schema.String, Schema.Unknown),
    buffers: Schema.Array(Schema.String),
  },
  /** A cell's UI elements are gone, usually because the cell ran again. */
  ElementsRemoved: { cellId: Schema.String },
  /** The kernel's answer to an `InvokeFunction` request. */
  FunctionResult: {
    functionCallId: Schema.String,
    /** False when the function no longer exists, for example after its cell ran again. */
    found: Schema.Boolean,
    value: Schema.Unknown,
    status: Schema.Struct({
      code: Schema.Literals(["ok", "error"]),
      title: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  },
});
export type WidgetEvent = typeof WidgetEvent.Type;

/**
 * Replays the notebook's current widget state, then streams live events.
 *
 * Open one subscription per webview after initializing its widget registries.
 * A hidden editor resumes its existing stream when it becomes visible.
 * A new webview only receives function results and custom messages sent
 * after it connects.
 */
export const WatchWidgets = Rpc.make("WatchWidgets", {
  success: WidgetEvent,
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
