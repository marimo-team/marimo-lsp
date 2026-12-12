/**
 * Sends widget requests to a Python host and decodes widget events from its notebook stream.
 *
 * @module
 */
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import type * as RendererProtocol from "../renderer/Protocol.ts";

// The marimo notifications that carry widget changes. Other notifications decode to None.
const decodeNotification = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      op: Schema.Literal("model-lifecycle"),
      model_id: Schema.String,
      message: Schema.Union([
        Schema.Struct({
          method: Schema.Literals(["open", "update"]),
          state: Schema.Record(Schema.String, Schema.Unknown),
          buffer_paths: Schema.Array(
            Schema.Array(Schema.Union([Schema.String, Schema.Int])),
          ),
          buffers: Schema.Array(Schema.String),
          esm_spec: Schema.optional(
            Schema.NullOr(
              Schema.Struct({ hash: Schema.String, url: Schema.String }),
            ),
          ),
        }),
        Schema.Struct({ method: Schema.Literal("close") }),
        Schema.Struct({
          method: Schema.Literal("custom"),
          content: Schema.Unknown,
          buffers: Schema.Array(Schema.String),
        }),
      ]),
    }),
    Schema.Struct({
      op: Schema.Literal("send-ui-element-message"),
      ui_element: Schema.String,
      message: Schema.Record(Schema.String, Schema.Unknown),
      buffers: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    }),
    Schema.Struct({
      op: Schema.Literal("remove-ui-elements"),
      cell_id: Schema.String,
    }),
    Schema.Struct({
      op: Schema.Literal("function-call-result"),
      function_call_id: Schema.String,
      found: Schema.Boolean,
      return_value: Schema.Unknown,
      status: Schema.Struct({
        code: Schema.Literals(["ok", "error"]),
        title: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ]),
);

/**
 * Creates the widget client and event decoder for one Python host.
 *
 * `httpClient` must already add the host's access token to each request.
 */
export function make(httpClient: HttpClient.HttpClient, baseUrl: string) {
  /** Returns None when the marimo payload has no supported widget notification. */
  const decodeEvent = (payload: unknown) =>
    Effect.sync((): Option.Option<RendererProtocol.WidgetEvent> => {
      const decoded = decodeNotification(payload);

      if (Option.isNone(decoded)) {
        return Option.none();
      }

      const event = decoded.value;
      switch (event.op) {
        case "model-lifecycle": {
          if (event.message.method === "close") {
            return Option.some({
              _tag: "ModelClosed",
              modelId: event.model_id,
            });
          }

          if (event.message.method === "custom") {
            return Option.some({
              _tag: "ModelMessage",
              modelId: event.model_id,
              content: event.message.content,
              buffers: event.message.buffers,
            });
          }

          return Option.some({
            _tag:
              event.message.method === "open" ? "ModelOpened" : "ModelUpdated",
            modelId: event.model_id,
            state: event.message.state,
            buffers: event.message.buffers,
            bufferPaths: event.message.buffer_paths,
            module: event.message.esm_spec,
          });
        }

        case "send-ui-element-message": {
          if (event.message.type === "marimo-ui-value-update") {
            return Option.some({
              _tag: "ElementValueChanged",
              elementId: event.ui_element,
              value: event.message.value,
            });
          }

          return Option.some({
            _tag: "ElementMessage",
            elementId: event.ui_element,
            message: event.message,
            buffers: event.buffers ?? [],
          });
        }

        case "remove-ui-elements": {
          return Option.some({
            _tag: "ElementsRemoved",
            cellId: event.cell_id,
          });
        }
      }

      return Option.some({
        _tag: "FunctionResult",
        functionCallId: event.function_call_id,
        found: event.found,
        value: event.return_value,
        status: event.status,
      });
    });

  const http = HttpClient.filterStatusOk(httpClient);
  const post = (path: string, payload: unknown) =>
    HttpClientRequest.post(baseUrl + "/api/kernel/" + path, {
      // The Python host gives the editor's session this fixed ID.
      headers: { "Marimo-Session-Id": "vscode" },
    }).pipe(
      HttpClientRequest.bodyJson(payload),
      Effect.flatMap(http.execute),
      Effect.flatMap((response) => response.json),
      Effect.asVoid,
    );

  return {
    client: {
      setUIElementValues: (
        request: typeof RendererProtocol.SetUIElementValues.payloadSchema.Type,
      ) => post("set_ui_element_value", request),
      sendModelValue: (
        request: typeof RendererProtocol.SendModelValue.payloadSchema.Type,
      ) => post("set_model_value", request),
      invokeFunction: (
        request: typeof RendererProtocol.InvokeFunction.payloadSchema.Type,
      ) => post("function_call", request),
    },
    decodeEvent,
  };
}

/** Widget mutations available on the notebook's current Python connection. */
export type Client = ReturnType<typeof make>["client"];
