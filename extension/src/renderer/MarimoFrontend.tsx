/**
 * Adapts marimo's frontend widgets, registries, and output components for a notebook webview.
 *
 * @module
 */
import { downloadSizeLimitAtom } from "@marimo-team/frontend/unstable_internal/components/data-table/download-policy/atoms.ts";
import { FUNCTIONS_REGISTRY } from "@marimo-team/frontend/unstable_internal/core/functions/FunctionRegistry.ts";
import { initialModeAtom } from "@marimo-team/frontend/unstable_internal/core/mode.ts";
import type { RequestId } from "@marimo-team/frontend/unstable_internal/core/network/DeferredRequestRegistry.ts";
import { requestClientAtom } from "@marimo-team/frontend/unstable_internal/core/network/requests.ts";
import type {
  EditRequests,
  RunRequests,
} from "@marimo-team/frontend/unstable_internal/core/network/types.ts";
import { store } from "@marimo-team/frontend/unstable_internal/core/state/jotai.ts";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, FiberSet, Stream } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import type { WidgetEvent } from "../widgets/Messages.ts";

import "@marimo-team/frontend/unstable_internal/css/common.css";
import "@marimo-team/frontend/unstable_internal/css/globals.css";
import "@marimo-team/frontend/unstable_internal/css/codehilite.css";
import "@marimo-team/frontend/unstable_internal/css/katex.min.css";
import "@marimo-team/frontend/unstable_internal/css/md.css";
import "@marimo-team/frontend/unstable_internal/css/admonition.css";
import "@marimo-team/frontend/unstable_internal/css/md-tooltip.css";
import "@marimo-team/frontend/unstable_internal/css/table.css";
import type * as Client from "./Client.ts";
// @ts-expect-error The JavaScript module provides runtime imports without declarations.
import * as untyped from "./marimo-frontend-untyped.js";
import type * as Protocol from "./Protocol.ts";

/** Returns the light or dark theme marimo resolved for this webview. */
const useTheme: () => { theme: "light" | "dark" } = untyped.useTheme;

const tableExportLimitMiB = 50;

/**
 * Connects marimo's UI elements and widget models to the renderer client.
 *
 * Call once per webview before subscribing to widget events. Run the returned
 * handler in stream order so each model is ready before its first update.
 * Closing the scope stops input, restores the previous request client, and
 * interrupts pending requests.
 */
export const connectWidgets = Effect.fn("MarimoFrontend.connectWidgets")(
  function* (rpc: Client.Interface) {
    // marimo's callbacks return promises that resolve to null on submission.
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const client: RunRequests = {
      sendFunctionRequest: (request) =>
        runPromise(rpc.InvokeFunction(request).pipe(Effect.as(null))),
      sendComponentValues: (request) =>
        runPromise(rpc.SetUIElementValues(request).pipe(Effect.as(null))),
      sendModelValue: (request) =>
        runPromise(rpc.SendModelValue(request).pipe(Effect.as(null))),
    };

    const previousClient = store.get(requestClientAtom);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        untyped.RuntimeState.INSTANCE.stop();
        store.set(requestClientAtom, previousClient);
      }),
    );

    store.set(initialModeAtom, "edit");
    // The shared frontend atom expects all editor methods. Notebook outputs use these three.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    store.set(requestClientAtom, client as EditRequests & RunRequests);

    // VS Code renders outputs outside marimo's editor. Enable plugin data URLs
    // here because marimo's usual run handler never sets this flag.
    store.set(untyped.hasRunAnyCellAtom, true);

    store.set(downloadSizeLimitAtom, {
      limitBytes: tableExportLimitMiB * 1024 * 1024,
      unavailableMessage: `This table is too large to download from a VS Code notebook output (limit: ${tableExportLimitMiB} MiB). Open the notebook in a browser to export it, or filter the data first.`,
    });

    untyped.initializePlugins();
    untyped.RuntimeState.INSTANCE.start(client.sendComponentValues);

    return (event: WidgetEvent) =>
      Effect.tryPromise(() => applyWidgetEvent(event));
  },
);

/** Sends kernel model changes through marimo's registry in delivery order. */
async function applyModelEvent(
  event: Extract<WidgetEvent, { modelId: string }>,
) {
  const send = (message: object): Promise<void> =>
    untyped.handleWidgetMessage(untyped.WIDGET_REGISTRY, {
      op: "model-lifecycle",
      model_id: event.modelId,
      message,
    });

  if (event._tag === "ModelClosed") {
    return send({ method: "close" });
  }
  if (event._tag === "ModelMessage") {
    return send({
      method: "custom",
      content: event.content,
      buffers: event.buffers,
    });
  }

  const message = {
    method: event._tag === "ModelOpened" ? "open" : "update",
    state: event.state,
    buffer_paths: event.bufferPaths,
    buffers: event.buffers,
    esm_spec: event.module,
  };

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

async function applyWidgetEvent(event: WidgetEvent): Promise<void> {
  switch (event._tag) {
    case "ElementValueChanged": {
      const { elementId, value } = event;
      const registry = untyped.UI_ELEMENT_REGISTRY;

      // A split editor can receive a replayed value before its element mounts.
      if (registry.has(elementId)) {
        registry.broadcastMessage(
          elementId,
          { type: "marimo-ui-value-update", value },
          [],
        );
      } else {
        registry.set(elementId, value);
      }
      return;
    }

    case "ElementMessage": {
      untyped.UI_ELEMENT_REGISTRY.broadcastMessage(
        event.elementId,
        event.message,
        event.buffers.map(
          (buffer) => new DataView(Uint8Array.fromBase64(buffer).buffer),
        ),
      );
      return;
    }

    case "ModelOpened":
    case "ModelUpdated":
    case "ModelClosed":
    case "ModelMessage":
      return applyModelEvent(event);

    case "FunctionResult": {
      // The kernel echoes the request ID that marimo's frontend generated.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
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
      untyped.UI_ELEMENT_REGISTRY.removeElementsByCell(event.cellId);
      return;
  }
}

/** Renders host media in the context of its originating cell. */
const OutputRenderer: React.FC<{
  cellId: typeof Schemas.CellId.Type;
  message: typeof Schemas.Media.Type & { channel: "output" };
}> = untyped.OutputRenderer;

/** Applies marimo's tooltip timing to interactive outputs. */
const TooltipProvider: React.FC<React.PropsWithChildren> =
  untyped.TooltipProvider;

function Media(props: Protocol.MediaItem) {
  return (
    <div className={useTheme().theme}>
      <TooltipProvider>
        <OutputRenderer
          cellId={props.cell_id}
          message={{ ...props.media, channel: "output" }}
        />
      </TooltipProvider>
    </div>
  );
}

/** Keeps one React root for marimo's media while the output element is mounted. */
export const renderMedia = Effect.fn("MarimoFrontend.renderMedia")(function* (
  element: HTMLDivElement,
  items: Stream.Stream<Protocol.MediaItem>,
) {
  const root = createRoot(element);
  yield* Effect.addFinalizer(() => Effect.sync(() => root.unmount()));

  // Commit each item before VS Code measures its height (#579, #598).
  yield* Stream.runForEach(items, (item) =>
    Effect.sync(() => flushSync(() => root.render(<Media {...item} />))),
  );
}, Effect.scoped);
