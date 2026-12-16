/**
 * Initializes a language server and shares the negotiated capabilities.
 * @module
 */
import { Context, Effect, Layer, Predicate } from "effect";

import * as Lsp from "../Lsp.ts";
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

/**
 * Shares an initialized connection between document synchronization and editor features.
 *
 * @example
 * const hover = Effect.gen(function* () {
 *   const connection = yield* Connection.Service
 *   return yield* connection.request("textDocument/hover", {
 *     textDocument: { uri: "file:///example.py" },
 *     position: { line: 0, character: 0 },
 *   })
 * })
 */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Connection",
) {}

/**
 * Provides a connection after sending the `initialized` notification.
 *
 * Register handlers for startup requests on `Protocol.Service` before building
 * this layer. The server has 30 seconds to answer `initialize`. After a successful
 * handshake, closing the scope gives it up to two seconds to shut down gracefully.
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

      const initializeResult = yield* protocol
        .request("initialize", {
          ...options.initialize,
          capabilities: clientCapabilities,
        })
        .pipe(Effect.timeout("30 seconds"));
      if (!Predicate.isObject(initializeResult?.capabilities)) {
        return yield* new Protocol.MessageError({
          method: "initialize",
          cause: {
            code: Lsp.ErrorCodes.MessageReadError,
            message: "Expected a server capabilities object",
          },
        });
      }
      yield* protocol.notify("initialized", {});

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
