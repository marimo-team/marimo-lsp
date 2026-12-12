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
 * Closing the webview releases all remaining outputs.
 */
export const make = Effect.fn("Webview.make")(function* (
  renderMedia: typeof Output.RenderMedia.Service,
) {
  const rpc = yield* Client.Service;
  const services = yield* Layer.build(
    Layer.mergeAll(
      BrowserHost.layer(),
      Layer.succeed(Output.RenderMedia, renderMedia),
      Output.Navigate.toLayer((request) =>
        rpc.NavigateToCell(request).pipe(Effect.ignore({ log: true })),
      ),
      Output.Save.toLayer(({ src }) =>
        Images.save(rpc, src).pipe(Effect.ignore({ log: true })),
      ),
      Output.Copy.toLayer(({ src }) =>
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

  function mount(key: string, element: HTMLElement, item: Protocol.OutputItem) {
    const scope = Scope.forkUnsafe(parent);
    const root = runSync(
      Renderer.mount(Output.component, item, element, {
        key,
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
      const item = decodeOutput(data.json());
      const current = outputs.get(data.id);
      if (current?.element === element) {
        current.root.send(Output.Message.HideToolbar());
        current.root.setProps(item);
      } else {
        dispose(data.id);
        outputs.set(data.id, mount(data.id, element, item));
      }

      // Effect UI flushes prop changes on a microtask. VS Code awaits
      // the render callback before measuring the updated output.
      return Promise.resolve();
    },
    disposeOutputItem(id) {
      if (id !== undefined) {
        dispose(id);
        return;
      }
      for (const key of outputs.keys()) {
        dispose(key);
      }
    },
  } satisfies vscode.RendererApi;
});
