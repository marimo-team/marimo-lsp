/**
 * Answers workspace configuration requests from a language server.
 * @module
 */
import { Effect, Layer, Schema } from "effect";

import * as Lsp from "../../Lsp.ts";
import * as Protocol from "../Protocol.ts";

const isConfigurationItems = Schema.is(
  Schema.Array(
    Schema.Struct({
      section: Schema.optionalKey(Schema.String),
      scopeUri: Schema.optionalKey(Schema.String),
    }),
  ),
);

/** Tells the server it can request settings for individual workspace folders. */
export function onBuildClientCapabilities(draft: Lsp.ClientCapabilities) {
  draft.workspace ??= {};
  draft.workspace.configuration = true;
}

/**
 * Resolves each requested section and scope in the order supplied by the server.
 *
 * Provide this layer to Connection.layer so the handler is ready at startup.
 * Return only settings intended for this server. Missing values become `null`
 * in the response and keep their position in the list.
 */
export const layer = <R>(
  resolve: (item: Lsp.ConfigurationItem) => Effect.Effect<unknown, never, R>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const protocol = yield* Protocol.Service;
      yield* protocol.onRequest("workspace/configuration", (params) => {
        if (!isConfigurationItems(params.items)) {
          return Effect.fail({
            code: Lsp.ErrorCodes.InvalidParams,
            message: "Expected an array of configuration items",
          });
        }
        return Effect.forEach(params.items, resolve);
      });
    }),
  );
