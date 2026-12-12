/**
 * Defines the widget requests and events that renderers exchange with a notebook.
 *
 * @module
 */
import { Schema } from "effect";
import { Rpc } from "effect/rpc";

/** The editor could not deliver the request to the notebook's kernel. */
export class RequestError extends Schema.TaggedError<
  RequestError,
  { readonly brand: unique symbol }
>()("Renderer.RequestError", {
  message: Schema.String,
}) {}

/** Changes the values of one or more marimo UI elements. */
export const SetUIElementValues = Rpc.make("SetUIElementValues", {
  payload: {
    objectIds: Schema.Array(Schema.String),
    /** The new value for the element at the same index in `objectIds`. */
    values: Schema.Array(Schema.Unknown),
  },
  error: RequestError,
});

/**
 * Sends a change from a widget to its model in the kernel.
 *
 * An `update` message sets some of the model's traits. A `custom` message
 * passes `content` to the widget's Python message handler.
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
    /** Base64 binary data. An update names the trait for each buffer in `bufferPaths`. */
    buffers: Schema.Array(Schema.String),
    /** A unique ID that lets marimo ignore a duplicate request. */
    token: Schema.optionalKey(Schema.String),
  },
  error: RequestError,
});

/**
 * Calls a Python function that a UI element registered, such as a table's
 * data loader.
 *
 * The request succeeds once the kernel accepts the call. The result arrives
 * later as a `FunctionResult` event with the same `functionCallId`.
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

// Buffers are base64 strings. `bufferPaths[i]` names the trait that holds `buffers[i]`.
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

/** A widget change sent to a renderer, in the order the notebook received it. */
export const WidgetEvent = Schema.TaggedUnion({
  /** A widget model was created with its full state. */
  ModelOpened: modelState,
  /** Some of a model's traits changed. Traits not listed keep their values. */
  ModelUpdated: modelState,
  /** A widget model was closed. Its views should be removed. */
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
