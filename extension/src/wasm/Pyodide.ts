/**
 * Sends Effect RPC requests to the Python module bundled with the extension.
 * The first request loads Pyodide. Concurrent and later requests share that
 * interpreter until extension deactivation.
 */
import * as NodeFs from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { Effect, Layer, Scope } from "effect";
import {
  RpcClient,
  RpcClientError,
  type RpcMessage,
  RpcSerialization,
} from "effect/rpc";
import type { loadPyodide as LoadPyodide } from "pyodide";

import * as ExtensionContext from "../platform/ExtensionContext.ts";

/** Pyodide proxy for the bundled RPC handlers. RpcClient decodes each reply. */
interface PythonModule {
  readonly call: (request: string) => string;
  readonly destroy: () => void;
}

function clientError(message: string, cause: unknown) {
  return new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: `${message}: ${String(cause)}`,
      cause,
    }),
  });
}

function loadHandlers(
  extensionDir: string,
): Effect.Effect<PythonModule, RpcClientError.RpcClientError> {
  return Effect.tryPromise({
    try: async () => {
      const require = NodeModule.createRequire(
        NodePath.join(extensionDir, "package.json"),
      );
      const {
        loadPyodide,
      }: {
        loadPyodide: typeof LoadPyodide;
      } = require("./bundled/wasm/pyodide.js");
      const bundleDir = NodePath.join(extensionDir, "bundled", "wasm");
      const pyodide = await loadPyodide({ indexURL: bundleDir });
      const archive = await NodeFs.readFile(
        NodePath.join(bundleDir, "site-packages.zip"),
      );
      const extractDir: string = pyodide.runPython(
        'import sysconfig\nsysconfig.get_path("purelib")',
      );
      // Pyodide expects a Uint8Array. Share the bytes already in Node's Buffer.
      pyodide.unpackArchive(
        new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength),
        "zip",
        { extractDir },
      );
      return pyodide.pyimport("marimo_lsp.rpc");
    },
    catch: (cause) =>
      clientError("Could not load bundled marimo in Pyodide", cause),
  });
}

export const layer = Layer.effect(
  RpcClient.Protocol,
  RpcClient.Protocol.make(
    Effect.fnUntraced(function* (reply) {
      const { extensionUri } = yield* ExtensionContext.Service;
      // The activation scope keeps the Python proxy alive across requests.
      const handlers = yield* Effect.cached(
        Effect.acquireRelease(loadHandlers(extensionUri.fsPath), (module) =>
          Effect.sync(() => module.destroy()),
        ).pipe(Scope.provide(yield* Effect.scope)),
      );

      const parser = RpcSerialization.json.makeUnsafe();
      return {
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: Effect.fnUntraced(function* (clientId, request) {
          if (request._tag !== "Request") return;
          const python = yield* handlers;
          const exit = yield* Effect.try({
            try: (): RpcMessage.ResponseExitEncoded["exit"] => {
              // SAFETY: RpcSerialization.json encodes a request object as a string.
              // @ts-expect-error - Parser.encode also covers binary and streaming transports.
              const encoded: string = parser.encode(request);
              const [exit] = parser.decode(python.call(encoded));
              // SAFETY: result.encode_exit returns one Success or Failure per call.
              // RpcClient decodes its value or error with the requesting RPC's schema.
              // @ts-expect-error - Parser.decode returns frames as unknown.
              return exit;
            },
            catch: (cause) =>
              clientError(`Could not call ${request.tag} in Pyodide`, cause),
          });
          yield* reply(clientId, { _tag: "Exit", requestId: request.id, exit });
        }),
      };
    }),
  ),
);
