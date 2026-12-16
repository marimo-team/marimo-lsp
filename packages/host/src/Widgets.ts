/**
 * Defines the widget requests and events shared by the kernel, host and renderers.
 * @module
 *
 * Import `@marimo-team/host/Widgets` to use the message schemas in a renderer.
 * A local host client can use `Session.Handle.widgets` to send requests and
 * subscribe to events for a notebook.
 */
import { type Effect, Schema } from "effect";

/**
 * Updates UI element values for all clients of a notebook.
 *
 * Pair each element ID in `objectIds` with the value at the same index in
 * `values`. Send both arrays in the same order and with the same length.
 */
export const SetUIElementValues = Schema.Struct({
  objectIds: Schema.Array(Schema.String),
  values: Schema.Array(Schema.Unknown),
});
export type SetUIElementValues = typeof SetUIElementValues.Type;

/**
 * Sends a change from a widget to its model in the kernel.
 *
 * An `update` changes the listed model properties. Each path in `bufferPaths`
 * locates the corresponding binary value in `state`. A `custom` message
 * passes `content` to the widget's Python handler.
 */
export const SendModelValue = Schema.Struct({
  modelId: Schema.String,
  message: Schema.Union([
    Schema.Struct({
      method: Schema.Literal("update"),
      state: Schema.Record(Schema.String, Schema.Unknown),
      bufferPaths: Schema.Array(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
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
});
export type SendModelValue = typeof SendModelValue.Type;

/**
 * Calls a Python function registered by a UI element, such as a table's data loader.
 *
 * Read the result through the widget stream. A successful
 * reply confirms submission. Match the later `FunctionResult` event to
 * the call by its `functionCallId`.
 */
export const InvokeFunction = Schema.Struct({
  functionCallId: Schema.String,
  /** The ID of the UI element that registered the function. */
  namespace: Schema.String,
  functionName: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
});
export type InvokeFunction = typeof InvokeFunction.Type;

// The path at index i locates the decoded bytes of buffers[i] within state.
const modelState = {
  modelId: Schema.String,
  state: Schema.Record(Schema.String, Schema.Unknown),
  bufferPaths: Schema.Array(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
  buffers: Schema.Array(Schema.String),
  /** The widget's JavaScript module, when the kernel provides one. */
  module: Schema.optional(
    Schema.NullOr(Schema.Struct({ hash: Schema.String, url: Schema.String })),
  ),
};

/** Describes one change or function result from the notebook. */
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

/** Submits widget requests and reports failures from the receiving connection. */
export interface Client<E> {
  readonly setUIElementValues: (request: SetUIElementValues) => Effect.Effect<void, E>;
  readonly sendModelValue: (request: SendModelValue) => Effect.Effect<void, E>;
  /** Acknowledges submission. The widget stream carries the result with the same functionCallId. */
  readonly invokeFunction: (request: InvokeFunction) => Effect.Effect<void, E>;
}
