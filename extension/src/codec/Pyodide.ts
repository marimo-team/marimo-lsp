/**
 * Provides NotebookCodec using the marimo installation bundled with the
 * extension. The first request loads Pyodide, even when several notebooks
 * open at once. Later requests share the interpreter until deactivation.
 */
import * as NodeFs from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { Effect, Layer, Result, Scope } from "effect";
import { RpcClient, type RpcMessage, RpcSerialization } from "effect/rpc";
import type { loadPyodide as LoadPyodide } from "pyodide";

import * as ExtensionContext from "../platform/ExtensionContext.ts";
import * as NotebookCodec from "./NotebookCodec.ts";

/** Pyodide proxy for marimo_lsp.codec. RpcClient validates the JSON it returns. */
interface PythonCodec {
  readonly call: (request: string) => string;
  readonly destroy: () => void;
}

function loadCodec(
  extensionDir: string,
): Effect.Effect<PythonCodec, NotebookCodec.CodecError> {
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
      return pyodide.pyimport("marimo_lsp.codec");
    },
    catch: (cause) =>
      new NotebookCodec.CodecError({
        message: `Could not load the bundled notebook codec in Pyodide: ${String(cause)}`,
      }),
  });
}

const toCodecError = (cause: unknown) =>
  cause instanceof NotebookCodec.CodecError
    ? cause
    : new NotebookCodec.CodecError({ message: String(cause) });

export const layer = Layer.effect(
  NotebookCodec.Service,
  Effect.gen(function* () {
    const { extensionUri } = yield* ExtensionContext.Service;
    // The activation scope keeps the Python proxy alive across requests.
    const codec = yield* Effect.cached(
      Effect.acquireRelease(loadCodec(extensionUri.fsPath), (module) =>
        Effect.sync(() => module.destroy()),
      ).pipe(Scope.provide(yield* Effect.scope)),
    );

    const parser = RpcSerialization.json.makeUnsafe();
    const callPython = Effect.fnUntraced(function* (
      request: RpcMessage.RequestEncoded,
    ) {
      const python = yield* codec;
      return yield* Effect.try({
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
        catch: toCodecError,
      });
    });
    const protocol = yield* RpcClient.Protocol.make((reply) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: Effect.fnUntraced(function* (clientId, request) {
          if (request._tag !== "Request") return;
          const result = yield* Effect.result(callPython(request));
          yield* reply(clientId, {
            _tag: "Exit",
            requestId: request.id,
            exit: Result.isSuccess(result)
              ? result.success
              : {
                  _tag: "Failure",
                  cause: [{ _tag: "Fail", error: result.failure }],
                },
          });
        }),
      }),
    );
    const client = yield* RpcClient.make(NotebookCodec.Rpcs).pipe(
      Effect.provideService(RpcClient.Protocol, protocol),
    );
    const decode = Effect.fn("NotebookCodec.decode")(function* (
      source: string,
    ) {
      return yield* client.Decode(source).pipe(Effect.mapError(toCodecError));
    });
    const encode = Effect.fn("NotebookCodec.encode")(function* (
      notebook: NotebookCodec.Notebook,
    ) {
      return yield* client.Encode(notebook).pipe(Effect.mapError(toCodecError));
    });
    return NotebookCodec.Service.of({ decode, encode });
  }),
);
