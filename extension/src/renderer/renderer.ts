/**
 * Owns the Effect services and output components for the lifetime of one notebook webview.
 *
 * @module
 */
import "./styles.css";
import { Effect, Exit, Layer, Scope } from "effect";
import styleText from "virtual:stylesheet";
import type * as vscode from "vscode-notebook-renderer";

import * as Client from "./Client.ts";
import * as MarimoFrontend from "./MarimoFrontend.tsx";
import * as Webview from "./Webview.ts";
import * as Widgets from "./Widgets.ts";

const mount = Effect.fn("Renderer.mount")(function* (
  context: vscode.RendererContext<unknown>,
) {
  const services = yield* Layer.build(
    Widgets.layer.pipe(Layer.provideMerge(Client.layer(context))),
  );

  // marimo copies styles with this title into each custom element's shadow root.
  const style = document.createElement("style");
  style.title = "marimo";
  style.textContent = styleText;
  document.head.appendChild(style);
  yield* Effect.addFinalizer(() => Effect.sync(() => style.remove()));

  return yield* Webview.make(MarimoFrontend.renderMedia).pipe(
    Effect.provideContext(services),
  );
});

/**
 * Activates the renderer once for a notebook webview.
 *
 * All output items share the same client and widget subscription. The renderer
 * releases both on `pagehide` or if activation fails.
 */
export const activate: vscode.ActivationFunction = async (context) => {
  const scope = await Effect.runPromise(Scope.make());
  const close = () => {
    void Effect.runPromise(Scope.close(scope, Exit.void));
  };
  window.addEventListener("pagehide", close, { once: true });

  return Effect.runPromise(
    mount(context).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => {
        window.removeEventListener("pagehide", close);
        return Scope.close(scope, Exit.failCause(cause));
      }),
    ),
  );
};
