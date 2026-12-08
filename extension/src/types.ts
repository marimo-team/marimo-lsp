import type { RunRequests } from "@marimo-team/frontend/unstable_internal/core/network/types.ts";
import type { components as Api } from "@marimo-team/openapi/src/api";

type Schemas = Api["schemas"];
export type CellId = Schemas["CellId"];

export type Notification = Schemas["KnownUnions"]["notification"];
export type NotificationOf<T extends Notification["op"]> = Extract<
  Notification,
  { op: T }
>;

type RequestParams<K extends keyof RunRequests> = Parameters<RunRequests[K]>[0];

/** Payloads for messages that notebook outputs can send to the extension host. */
type RendererCommandMap = {
  "update-ui-element": RequestParams<"sendComponentValues">;
  "set-model-value": RequestParams<"sendModelValue">;
  "invoke-function": RequestParams<"sendFunctionRequest">;
  "navigate-to-cell": { cellId: string };
  // The renderer asks the host to fetch cross-origin images. A copy request
  // carries an ID so the renderer can match the reply to the clipboard action.
  "save-image": { src: string; suggestedName: string };
  "copy-image": { src: string; requestId: string };
};
type RendererCommandMessageOf<K extends keyof RendererCommandMap> = {
  [C in keyof RendererCommandMap]: {
    command: C;
    params: RendererCommandMap[C];
  };
}[K];

/** A command sent from the notebook renderer to the extension host. */
export type RendererCommand = RendererCommandMessageOf<
  keyof RendererCommandMap
>;

/**
 * Reply to a renderer `copy-image` request. `dataUri` is null when the host
 * could not fetch/decode the image, so the renderer can fall back gracefully.
 */
export type ImageDataResult = {
  op: "image-data-result";
  requestId: string;
  dataUri: string | null;
};

/** Notifications and image replies that the notebook renderer accepts. */
export type RendererReceiveMessage =
  | NotificationOf<"remove-ui-elements">
  | NotificationOf<"send-ui-element-message">
  | NotificationOf<"function-call-result">
  | NotificationOf<"model-lifecycle">
  | ImageDataResult;

/** Commands that embedded HTML may ask the renderer to forward to the host. */
export type MarimoHtmlPublish = keyof Pick<
  RendererCommandMap,
  "navigate-to-cell"
>;
export type MarimoHtmlPublishOf<K extends MarimoHtmlPublish> =
  RendererCommandMessageOf<K>;
export type MarimoHtmlPublishMessage = MarimoHtmlPublishOf<MarimoHtmlPublish>;

/**
 * Returns an HTML link labeled `cell-${cellIndex}`. Clicking it asks the
 * renderer to navigate to the cell identified by `cellId`.
 */
export function createCellNavigationLink(
  cellId: string,
  cellIndex: number,
): string {
  const msg: MarimoHtmlPublishOf<"navigate-to-cell"> = {
    command: "navigate-to-cell",
    params: { cellId },
  };
  const encoded = JSON.stringify(msg).replace(/"/g, "&quot;");
  return `<a href="#" data-message="${encoded}" onclick="event.preventDefault(); window.parent.postMessage(JSON.parse(this.getAttribute('data-message')), '*'); return false;">cell-${cellIndex}</a>`;
}
