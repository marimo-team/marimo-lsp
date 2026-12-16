/**
 * Owns the Effect services and output components for the lifetime of one notebook webview.
 *
 * @module
 */
import { Effect, Exit, Layer, Scope, Stream } from "effect";
import type * as vscode from "vscode-notebook-renderer";

import * as MarimoFrontend from "#marimo-frontend";

import * as Client from "./Client.ts";
import type * as Protocol from "./Protocol.ts";
import * as Webview from "./Webview.ts";
import * as Widgets from "./Widgets.ts";

import frontendStyles from "#marimo-frontend/index.css?raw";
import styles from "./styles.css?inline";

const renderMedia = Effect.fn("Renderer.renderMedia")(function* (
  element: HTMLDivElement,
  items: Stream.Stream<Protocol.MediaItem>,
) {
  const output = MarimoFrontend.createOutput(element);
  yield* Effect.addFinalizer(() => Effect.sync(output.dispose));
  yield* Stream.runForEach(items, (item) =>
    Effect.sync(() => output.render(item)),
  );
}, Effect.scoped);

const mount = Effect.fn("Renderer.mount")(function* (
  context: vscode.RendererContext<unknown>,
) {
  const services = yield* Layer.build(
    Widgets.layer.pipe(Layer.provideMerge(Client.layer(context))),
  );

  // marimo copies styles with this title into each custom element's shadow root.
  const style = document.createElement("style");
  style.title = "marimo";
  style.textContent = styles + frontendStyles;
  document.head.appendChild(style);
  yield* Effect.addFinalizer(() => Effect.sync(() => style.remove()));

  return yield* Webview.make(renderMedia).pipe(Effect.provideContext(services));
});

/**
 * Activates the renderer once for a notebook webview.
 *
 * All output items share the same client and widget subscription. The renderer
 * releases both on `pagehide` or if activation fails.
 */
export const activate: vscode.ActivationFunction = (context) => {
  const scope = Scope.makeUnsafe();
  const close = () => {
    Effect.runFork(Scope.close(scope, Exit.void));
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
