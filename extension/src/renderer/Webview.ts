/**
 * Mounts one Effect UI component per VS Code output ID.
 *
 * @module
 */
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { Renderer } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import type * as vscode from "vscode-notebook-renderer";

import * as Client from "./Client.ts";
import * as Images from "./Images.ts";
import * as Output from "./Output.ts";
import * as Protocol from "./Protocol.ts";

const decodeOutput = Schema.decodeUnknownSync(Protocol.OutputItem);

/**
 * Creates the render and dispose callbacks for one notebook webview.
 *
 * A cell can produce several outputs. Each output ID keeps its own model
 * and scope until VS Code disposes it or moves it to a different element.
 * Closing the webview releases all remaining outputs. VS Code awaits the
 * returned render promise before measuring the element.
 */
export const make = Effect.fn("Webview.make")(function* (
  renderMedia: Output.RenderMedia,
) {
  const component = Output.make(renderMedia);
  const rpc = yield* Client.Service;
  const services = yield* Layer.build(
    Layer.mergeAll(
      BrowserHost.layer(),
      Output.NavigateToCell.toLayer((request) =>
        rpc.NavigateToCell(request).pipe(Effect.ignore({ log: true })),
      ),
      Output.SaveImage.toLayer(({ src }) =>
        Images.save(rpc, src).pipe(Effect.ignore({ log: true })),
      ),
      Output.CopyImage.toLayer(({ src }) =>
        Images.copy(rpc, src).pipe(
          Effect.tapError((error) =>
            Effect.logError("Could not copy image", error),
          ),
          Effect.isSuccess,
        ),
      ),
    ),
  );
  const runSync = Effect.runSyncWith(services);
  const runFork = Effect.runForkWith(services);
  const parent = yield* Effect.scope;

  function mount(id: string, element: HTMLElement, item: Protocol.OutputItem) {
    const scope = Scope.forkUnsafe(parent);
    const root = runSync(
      Renderer.mount(component, item, element, {
        key: id,
        head: false,
      }).pipe(Scope.provide(scope)),
    );
    return { element, root, scope };
  }

  const outputs = new Map<string, ReturnType<typeof mount>>();

  function dispose(id: string) {
    const output = outputs.get(id);
    if (output) {
      outputs.delete(id);
      runFork(Scope.close(output.scope, Exit.void));
    }
  }

  return {
    renderOutputItem(data: Pick<vscode.OutputItem, "id" | "json">, element) {
      // Decode before replacing a working output so a malformed update leaves it intact.
      const item = decodeOutput(data.json());
      const current = outputs.get(data.id);
      if (current?.element === element) {
        current.root.send(Output.Message.HideToolbar());
        current.root.setProps(item);
      } else {
        dispose(data.id);
        outputs.set(data.id, mount(data.id, element, item));
      }

      // Let Effect UI flush the new props before VS Code measures the output.
      return Promise.resolve();
    },
    disposeOutputItem(id) {
      if (id !== undefined) {
        dispose(id);
        return;
      }
      for (const outputId of outputs.keys()) {
        dispose(outputId);
      }
    },
  } satisfies vscode.RendererApi;
});
