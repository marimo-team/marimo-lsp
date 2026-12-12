/** Adapts marimo's frontend components and request types for the VS Code renderer. */
import {
  type DownloadSizeLimit,
  downloadSizeLimitAtom,
} from "@marimo-team/frontend/unstable_internal/components/data-table/download-policy/atoms.ts";
import type { CellId } from "@marimo-team/frontend/unstable_internal/core/cells/ids.ts";
import { FUNCTIONS_REGISTRY } from "@marimo-team/frontend/unstable_internal/core/functions/FunctionRegistry.ts";
import type { OutputMessage } from "@marimo-team/frontend/unstable_internal/core/kernel/messages.ts";
import { initialModeAtom } from "@marimo-team/frontend/unstable_internal/core/mode.ts";
import { requestClientAtom } from "@marimo-team/frontend/unstable_internal/core/network/requests.ts";
import type {
  EditRequests,
  RunRequests,
} from "@marimo-team/frontend/unstable_internal/core/network/types.ts";
import { store } from "@marimo-team/frontend/unstable_internal/core/state/jotai.ts";
import { safeExtractSetUIElementMessageBuffers } from "@marimo-team/frontend/unstable_internal/utils/json/base64.ts";

import type { NotificationOf } from "../types.ts";

import "@marimo-team/frontend/unstable_internal/css/common.css";
import "@marimo-team/frontend/unstable_internal/css/globals.css";
import "@marimo-team/frontend/unstable_internal/css/codehilite.css";
import "@marimo-team/frontend/unstable_internal/css/katex.min.css";
import "@marimo-team/frontend/unstable_internal/css/md.css";
import "@marimo-team/frontend/unstable_internal/css/admonition.css";
import "@marimo-team/frontend/unstable_internal/css/md-tooltip.css";
import "@marimo-team/frontend/unstable_internal/css/table.css";
// @ts-expect-error - untyped JS bridge to avoid type-checking marimo internals (see marimo-frontend-untyped.js)
import * as untyped from "./marimo-frontend-untyped.js";

/** Returns the light or dark theme marimo resolved for this webview. */
export const useTheme: () => { theme: "light" | "dark" } = untyped.useTheme;

export type RequestClient = EditRequests & RunRequests;
export type { CellId, DownloadSizeLimit };

/**
 * Initializes marimo widgets with the renderer's request client. Pass
 * `downloadSizeLimit` to apply the host's size limit to table exports and copies.
 */
export function initialize(
  client: RequestClient,
  downloadSizeLimit?: DownloadSizeLimit,
) {
  store.set(initialModeAtom, "edit");
  store.set(requestClientAtom, client);
  // VS Code renders outputs outside marimo's editor. Enable plugin data URLs
  // here because marimo's usual run handler never sets this flag.
  store.set(untyped.hasRunAnyCellAtom, true);

  if (downloadSizeLimit) {
    store.set(downloadSizeLimitAtom, downloadSizeLimit);
  }

  untyped.initializePlugins();
  untyped.RuntimeState.INSTANCE.start(client.sendComponentValues);
}

// vendored from https://github.com/marimo-team/marimo/blob/111b24f/frontend/src/core/websocket/useMarimoWebSocket.tsx#L110-L134
export function handleSendUiElementMessage(
  msg: NotificationOf<"send-ui-element-message">,
) {
  const uiElement = msg.ui_element;
  const message = msg.message;
  const buffers = safeExtractSetUIElementMessageBuffers(msg);

  if (uiElement) {
    untyped.UI_ELEMENT_REGISTRY.broadcastMessage(uiElement, message, buffers);
  }
}

export function handleModelLifecycle(msg: NotificationOf<"model-lifecycle">) {
  void untyped.handleWidgetMessage(untyped.WIDGET_REGISTRY, msg);
}

export function handleFunctionCallResult(
  msg: NotificationOf<"function-call-result">,
) {
  FUNCTIONS_REGISTRY.resolve(msg.function_call_id, msg);
  return;
}

export function handleRemoveUIElements(
  msg: NotificationOf<"remove-ui-elements">,
) {
  // A later output can reuse the cell ID. Drop the old widget values first.
  const cellId = msg.cell_id;
  untyped.UI_ELEMENT_REGISTRY.removeElementsByCell(cellId);
}

/** A cell's display output, if present, and its console messages in display order. */
export interface CellRuntimeState {
  readonly output: OutputMessage | null;
  readonly consoleOutputs: ReadonlyArray<OutputMessage>;
}

export const OutputRenderer: React.FC<{
  message: OutputMessage;
  cellId?: CellId;
}> = untyped.OutputRenderer;

export const ConsoleOutput: React.FC<{
  cellId: CellId;
  cellName: string;
  consoleOutputs: ReadonlyArray<OutputMessage>;
  stale: boolean;
  debuggerActive: boolean;
  onSubmitDebugger: (text: string, index: number) => void;
}> = untyped.ConsoleOutput;

// SAFETY: `untyped` is an intentional escape hatch for marimo's frontend
// exports (see module docstring + marimo-frontend-untyped.js). Each re-export
// asserts the expected shape at this single boundary.
export const TooltipProvider: React.FC<
  React.PropsWithChildren<{ container: HTMLElement | null }>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
> = untyped.TooltipProvider as React.FC<
  React.PropsWithChildren<{ container: HTMLElement | null }>
>;
