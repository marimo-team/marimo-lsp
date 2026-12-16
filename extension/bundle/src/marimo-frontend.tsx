/**
 * Connects marimo's output components to one notebook webview.
 * @module
 */
import { downloadSizeLimitAtom } from "@marimo-team/frontend/unstable_internal/components/data-table/download-policy/atoms.ts";
import { hasRunAnyCellAtom } from "@marimo-team/frontend/unstable_internal/components/editor/cell/useRunCells.ts";
import {
  type MimeType,
  OutputRenderer,
} from "@marimo-team/frontend/unstable_internal/components/editor/Output.tsx";
import { TooltipProvider } from "@marimo-team/frontend/unstable_internal/components/ui/tooltip.tsx";
import type {
  CellId,
  UIElementId,
} from "@marimo-team/frontend/unstable_internal/core/cells/ids.ts";
import { UI_ELEMENT_REGISTRY } from "@marimo-team/frontend/unstable_internal/core/dom/uiregistry.ts";
import { FUNCTIONS_REGISTRY } from "@marimo-team/frontend/unstable_internal/core/functions/FunctionRegistry.ts";
import type { ModelLifecycle } from "@marimo-team/frontend/unstable_internal/core/kernel/messages.ts";
import { RuntimeState } from "@marimo-team/frontend/unstable_internal/core/kernel/RuntimeState.ts";
import { initialModeAtom } from "@marimo-team/frontend/unstable_internal/core/mode.ts";
import type { RequestId } from "@marimo-team/frontend/unstable_internal/core/network/DeferredRequestRegistry.ts";
import { requestClientAtom } from "@marimo-team/frontend/unstable_internal/core/network/requests.ts";
import type {
  EditRequests,
  RunRequests,
} from "@marimo-team/frontend/unstable_internal/core/network/types.ts";
import { store } from "@marimo-team/frontend/unstable_internal/core/state/jotai.ts";
import {
  handleWidgetMessage,
  WIDGET_REGISTRY,
} from "@marimo-team/frontend/unstable_internal/plugins/impl/anywidget/registry.ts";
import { initializePlugins } from "@marimo-team/frontend/unstable_internal/plugins/plugins.ts";
import { useTheme } from "@marimo-team/frontend/unstable_internal/theme/useTheme.ts";
import type { Base64String } from "@marimo-team/frontend/unstable_internal/utils/json/base64.ts";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import type { MediaItem } from "../../src/renderer/Protocol.ts";
import type {
  InvokeFunction,
  SetUIElementValues,
  SendModelValue,
  WidgetEvent,
} from "../../src/widgets/Messages.ts";

const tableExportLimitMiB = 50;

/** Each request resolves on submission. Function results arrive as widget events. */
export interface WidgetClient {
  readonly sendFunctionRequest: (request: InvokeFunction) => Promise<null>;
  readonly sendComponentValues: (request: SetUIElementValues) => Promise<null>;
  readonly sendModelValue: (request: SendModelValue) => Promise<null>;
}

/** Starts the widget runtime and returns a cleanup function for the webview. */
export function connectWidgets(client: WidgetClient): () => void {
  const previousClient = store.get(requestClientAtom);
  function disconnect() {
    RuntimeState.INSTANCE.stop();
    store.set(requestClientAtom, previousClient);
  }
  try {
    store.set(initialModeAtom, "edit");
    const requests: RunRequests = client;
    // SAFETY: marimo shares this atom with the editor. Only output components
    // mount here, and their three callbacks are checked against RunRequests.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    store.set(requestClientAtom, requests as EditRequests & RunRequests);

    // VS Code renders outputs outside marimo's editor. Enable plugin data URLs
    // here because marimo's usual run handler never sets this flag.
    store.set(hasRunAnyCellAtom, true);

    store.set(downloadSizeLimitAtom, {
      limitBytes: tableExportLimitMiB * 1024 * 1024,
      unavailableMessage: `This table is too large to download from a VS Code notebook output (limit: ${tableExportLimitMiB} MiB). Open the notebook in a browser to export it, or filter the data first.`,
    });

    initializePlugins();
    RuntimeState.INSTANCE.start(client.sendComponentValues);

    return disconnect;
  } catch (error) {
    disconnect();
    throw error;
  }
}

/** Applies one event. Await each call so models exist before their first update. */
export async function applyWidgetEvent(event: WidgetEvent): Promise<void> {
  // SAFETY: The kernel returns the same IDs used to register these elements
  // and calls. marimo uses their string values as lookup keys.
  /* oxlint-disable typescript/no-unsafe-type-assertion */
  switch (event._tag) {
    case "ElementValueChanged": {
      const elementId = event.elementId as UIElementId;
      const registry = UI_ELEMENT_REGISTRY;

      // A split editor can receive a replayed value before its element mounts.
      if (registry.has(elementId)) {
        registry.broadcastMessage(
          elementId,
          { type: "marimo-ui-value-update", value: event.value },
          [],
        );
      } else {
        registry.set(elementId, event.value);
      }
      return;
    }

    case "ElementMessage": {
      UI_ELEMENT_REGISTRY.broadcastMessage(
        event.elementId as UIElementId,
        event.message,
        event.buffers.map(
          (buffer) => new DataView(Uint8Array.fromBase64(buffer).buffer),
        ),
      );
      return;
    }

    case "FunctionResult": {
      const id = event.functionCallId as RequestId;
      FUNCTIONS_REGISTRY.resolve(id, {
        function_call_id: id,
        found: event.found,
        return_value: event.value,
        status: event.status,
      });
      return;
    }

    case "ElementsRemoved":
      UI_ELEMENT_REGISTRY.removeElementsByCell(event.cellId as CellId);
      return;
  }
  /* oxlint-enable typescript/no-unsafe-type-assertion */

  // SAFETY: The kernel supplies the model ID and base64 buffers. marimo
  // validates the ID, decodes the buffers and only reads the buffer paths.
  /* oxlint-disable typescript/no-unsafe-type-assertion */
  const send = (message: ModelLifecycle["message"]): Promise<void> =>
    handleWidgetMessage(WIDGET_REGISTRY, {
      model_id: event.modelId as ModelLifecycle["model_id"],
      message,
    });

  if (event._tag === "ModelClosed") {
    return send({ method: "close" });
  }
  if (event._tag === "ModelMessage") {
    return send({
      method: "custom",
      content: event.content,
      buffers: event.buffers as Base64String[],
    });
  }

  const message = {
    method: event._tag === "ModelOpened" ? "open" : "update",
    state: event.state,
    buffer_paths: event.bufferPaths as (string | number)[][],
    buffers: event.buffers as Base64String[],
    esm_spec: event.module,
  } satisfies ModelLifecycle["message"];
  /* oxlint-enable typescript/no-unsafe-type-assertion */

  // VS Code can mount a view before its model arrives. In marimo 0.26.1
  // that view starts with an empty stylesheet and only refreshes it on
  // change:_css. Send the initial CSS as a kernel update to trigger it.
  if (event._tag === "ModelOpened" && typeof event.state._css === "string") {
    const { _css, ...state } = event.state;
    await send({ ...message, state });
    return send({
      method: "update",
      state: { _css },
      buffers: [],
      buffer_paths: [],
    });
  }

  return send(message);
}

function Media(props: MediaItem) {
  // SAFETY: Both protocols represent cell IDs as strings. As in marimo's
  // valueOutput, the kernel selects the MIME type for the output renderer.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const cellId = String(props.cell_id) as CellId;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const mimetype = props.media.mimetype as MimeType;
  return (
    <div className={useTheme().theme}>
      <TooltipProvider>
        <OutputRenderer
          cellId={cellId}
          message={{ channel: "output", data: props.media.data, mimetype }}
        />
      </TooltipProvider>
    </div>
  );
}

/** Reuses a React root until VS Code disposes the output. */
export function createOutput(element: HTMLDivElement): {
  render(item: MediaItem): void;
  readonly dispose: () => void;
} {
  const root = createRoot(element);
  return {
    render(item) {
      // Commit each item before VS Code measures its height (#579, #598).
      flushSync(() => root.render(<Media {...item} />));
    },
    dispose: () => root.unmount(),
  };
}
