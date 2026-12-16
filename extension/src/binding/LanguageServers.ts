/**
 * Manages the language servers that marimo starts for notebook cells.
 * @module
 */
import { Context, Duration, Effect, Layer, LayerRef } from "effect";

import * as Notebook from "../lsp/documents/Notebook.ts";
import * as Pyrefly from "../lsp/servers/Pyrefly.ts";
import * as Ruff from "../lsp/servers/Ruff.ts";
import * as Ty from "../lsp/servers/Ty.ts";

export interface Interface {
  /** Stops existing sessions and starts watching for enabled servers again. */
  readonly restart: Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/LanguageServers",
) {}

const servers = Layer.mergeAll(
  Ruff.layer.pipe(Layer.provide(Notebook.layer)),
  Layer.mergeAll(Ty.layer, Pyrefly.layer).pipe(
    Layer.provide(Notebook.layerForTypeCheckers),
  ),
);

// These layers run in the background. Keep them alive between commands until
// the user requests a restart or the extension deactivates.
export const layer = Layer.effect(
  Service,
  LayerRef.make(servers, {
    preload: true,
    idleTimeToLive: Duration.infinity,
  }).pipe(Effect.map((ref) => Service.of({ restart: ref.refresh }))),
);
