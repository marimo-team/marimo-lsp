/**
 * Sends widget requests to a Python host and decodes widget events from its notebook stream.
 *
 * @module
 */
import type * as Widgets from "@marimo-team/host/Widgets";
import { Effect, Option, Schema } from "effect";
import {
  type HttpBody,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
} from "effect/http";

export type Client = Widgets.Client<
  HttpBody.HttpBodyError | HttpClientError.HttpClientError
>;

/** One authenticated Python connection handles both requests and incoming notifications. */
export interface Interface {
  readonly client: Client;
  readonly decodeEvent: (
    payload: unknown,
  ) => Effect.Effect<Option.Option<Widgets.WidgetEvent>>;
}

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
export function make(
  httpClient: HttpClient.HttpClient,
  baseUrl: string,
): Interface {
  const http = HttpClient.filterStatusOk(httpClient);

  // Inline kernel-owned modules before they reach a webview. Relative URLs
  // in the webview resolve against the notebook directory.
  // TODO: Once the minimum supported marimo version lets SessionManager disable
  // virtual files, pass virtual_file_storage=None in the Python host and remove
  // this resolver. The kernel can then emit data URLs directly.
  const resolveModuleUrl = Effect.fn("WidgetHost.resolveModuleUrl")(function* (
    url: string,
  ) {
    if (!/^\.\/@file\/\d+-[\w.-]+\.js$/.test(url)) {
      return url;
    }

    return yield* http.get(new URL(url, baseUrl)).pipe(
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.map(
        (bytes) =>
          `data:text/javascript;base64,${Buffer.from(bytes).toString("base64")}`,
      ),
      // A replay may reference a file already released by a rerun. Let the
      // widget report its load error and keep delivering other notebook events.
      Effect.catch(() =>
        Effect.logWarning("Could not read widget module").pipe(
          Effect.annotateLogs({ url }),
          Effect.as(url),
        ),
      ),
    );
  });

  /** Returns None when the marimo payload has no supported widget notification. */
  const decodeEvent = Effect.fnUntraced(function* (
    payload: unknown,
  ): Effect.fn.Return<Option.Option<Widgets.WidgetEvent>> {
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

        const spec = event.message.esm_spec;
        return Option.some({
          _tag:
            event.message.method === "open" ? "ModelOpened" : "ModelUpdated",
          modelId: event.model_id,
          state: event.message.state,
          buffers: event.message.buffers,
          bufferPaths: event.message.buffer_paths,
          module: spec
            ? { ...spec, url: yield* resolveModuleUrl(spec.url) }
            : spec,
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

  const setUIElementValues = Effect.fn("WidgetHost.setUIElementValues")(
    (request: Widgets.SetUIElementValues) =>
      post("set_ui_element_value", request),
  );
  const sendModelValue = Effect.fn("WidgetHost.sendModelValue")(
    (request: Widgets.SendModelValue) => post("set_model_value", request),
  );
  const invokeFunction = Effect.fn("WidgetHost.invokeFunction")(
    (request: Widgets.InvokeFunction) => post("function_call", request),
  );

  return {
    client: { setUIElementValues, sendModelValue, invokeFunction },
    decodeEvent,
  };
}
