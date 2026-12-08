/**
 * Runs unary marimo RPCs inside the extension host. The first call loads
 * Pyodide and the bundled packages. Later calls share the interpreter.
 */
import * as NodeFs from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { Effect, Layer, Result, Scope } from "effect";
import { RpcClient, type RpcMessage, RpcSerialization } from "effect/rpc";
import type { loadPyodide as LoadPyodide } from "pyodide";

import * as ExtensionContext from "../platform/ExtensionContext.ts";
import * as NotebookCodec from "./NotebookCodec.ts";

/** The only untyped foreign call. RpcClient checks each reply's schema. */
interface PythonModule {
  readonly call: (method: string, json: string) => string;
  readonly destroy: () => void;
}

async function loadMarimo(extensionDir: string): Promise<PythonModule> {
  const require = NodeModule.createRequire(
    NodePath.join(extensionDir, "package.json"),
  );
  const {
    loadPyodide,
  }: { loadPyodide: typeof LoadPyodide } = require("./bundled/wasm/pyodide.js");
  const bundle = NodePath.join(extensionDir, "bundled", "wasm");
  const pyodide = await loadPyodide({ indexURL: bundle });
  const archive = await NodeFs.readFile(
    NodePath.join(bundle, "site-packages.zip"),
  );
  const extractDir: string = pyodide.runPython(
    'import sysconfig\nsysconfig.get_path("purelib")',
  );
  pyodide.unpackArchive(
    new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength),
    "zip",
    { extractDir },
  );
  return pyodide.pyimport("marimo_lsp.codec");
}

const codecError = (cause: unknown) =>
  cause instanceof NotebookCodec.CodecError
    ? cause
    : new NotebookCodec.CodecError({ message: String(cause) });

export const layer = Layer.effect(
  NotebookCodec.Service,
  Effect.gen(function* () {
    const { extensionUri } = yield* ExtensionContext.Service;
    const module = yield* Effect.cached(
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () => loadMarimo(extensionUri.fsPath),
          catch: codecError,
        }),
        (module) => Effect.sync(() => module.destroy()),
      ).pipe(Scope.provide(yield* Effect.scope)),
    );

    const invoke = Effect.fnUntraced(function* (
      request: RpcMessage.RequestEncoded,
    ) {
      const python = yield* module;
      return yield* Effect.try({
        try: (): unknown =>
          JSON.parse(python.call(request.tag, JSON.stringify(request.payload))),
        catch: codecError,
      });
    });
    const protocol = yield* RpcClient.Protocol.make((reply) =>
      Effect.succeed({
        codecFor: RpcSerialization.json.codecFor,
        supportsAck: false,
        supportsTransferables: false,
        send: Effect.fnUntraced(function* (clientId, request) {
          if (request._tag !== "Request") return;
          const result = yield* Effect.result(invoke(request));
          yield* reply(clientId, {
            _tag: "Exit",
            requestId: request.id,
            exit: Result.isSuccess(result)
              ? { _tag: "Success", value: result.success }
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
      return yield* client.Decode(source).pipe(Effect.mapError(codecError));
    });
    const encode = Effect.fn("NotebookCodec.encode")(function* (
      notebook: NotebookCodec.Notebook,
    ) {
      return yield* client.Encode(notebook).pipe(Effect.mapError(codecError));
    });
    return NotebookCodec.Service.of({ decode, encode });
  }),
);
