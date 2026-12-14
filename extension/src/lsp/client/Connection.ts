/**
 * Initializes a language server and shares the negotiated capabilities.
 * @module
 */
import { Context, Effect, Layer } from "effect";
import * as Lsp from "vscode-languageserver-protocol";

import * as Protocol from "./Protocol.ts";

/** Describes what a feature advertises during initialization. */
export interface Feature {
  /**
   * Adds this feature's capabilities to the `initialize` request.
   *
   * Update the draft synchronously and preserve fields set by earlier hooks.
   * Each connection gets a fresh draft. Do not retain it after the hook returns.
   */
  readonly onBuildClientCapabilities: (draft: Lsp.ClientCapabilities) => void;
}

/** Configures the initialization handshake with one language server. */
export interface Options {
  /** Supplies the `initialize` parameters other than client capabilities. */
  readonly initialize: Omit<Lsp.InitializeParams, "capabilities">;

  /**
   * Lists the features to advertise during initialization.
   *
   * The connection runs the capability hooks in order. Register providers
   * separately once the server has returned its capabilities.
   */
  readonly features?: readonly Feature[];
}

/** Exchanges typed messages with one initialized language server. */
export interface Interface extends Omit<Protocol.Interface, "shutdown"> {
  /** Capabilities the server returned in its `initialize` response. */
  readonly capabilities: Lsp.ServerCapabilities;

  /** Server name and optional version, when reported by the server. */
  readonly serverInfo: Lsp.ServerInfo | undefined;
}

/** Shares one connection between document synchronization and editor features. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Connection",
) {}

/**
 * Provides a connection after sending the `initialized` notification.
 *
 * Install handlers for startup requests on Protocol.Service before building
 * this layer. A successful handshake enables graceful shutdown on release.
 */
export const layer = (options: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const protocol = yield* Protocol.Service;

      const clientCapabilities: Lsp.ClientCapabilities = {};
      for (const feature of options.features ?? []) {
        feature.onBuildClientCapabilities(clientCapabilities);
      }

      const initializeResult = yield* protocol.request(
        Lsp.InitializeRequest.type,
        {
          ...options.initialize,
          capabilities: clientCapabilities,
        },
      );
      yield* protocol.notify(Lsp.InitializedNotification.type, {});

      yield* Effect.addFinalizer(() => protocol.shutdown);

      return Service.of({
        capabilities: initializeResult.capabilities,
        serverInfo: initializeResult.serverInfo,
        request: protocol.request,
        notify: protocol.notify,
        subscribe: protocol.subscribe,
        onRequest: protocol.onRequest,
        closed: protocol.closed,
      });
    }),
  );
