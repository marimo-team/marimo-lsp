/**
 * Loads the WebAssembly module and manages each library instance.
 * @module
 */
import { Effect, Schema } from "effect";
import { RpcMessage } from "effect/rpc";

import { wasmSource } from "#platform";

import init, { Library } from "../../rust/target/bindings/marimo_wasm.js";

// Concurrent layers share initialization. A failed load can be retried.
let initialization: ReturnType<typeof init> | undefined;

const encodeDefect = Schema.encodeSync(Schema.toCodecJson(Schema.Defect()));

/** Creates a request handler whose analysis caches live until the scope closes. */
export const makeHandler = Effect.gen(function* () {
  const library = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      initialization ??= init({ module_or_path: wasmSource() }).catch((cause) => {
        initialization = undefined;
        throw cause;
      });
      await initialization;
      return new Library();
    }),
    (instance) => Effect.sync(() => instance.free()),
  );

  return (request: RpcMessage.RequestEncoded): RpcMessage.ResponseExitEncoded => {
    try {
      return {
        _tag: "Exit",
        requestId: request.id,
        exit: JSON.parse(library.call(JSON.stringify(request))),
      };
    } catch (cause) {
      // Rust returns typed failures in the response. Only unexpected exceptions reach here.
      return RpcMessage.ResponseExitDieEncoded({
        requestId: RpcMessage.RequestId(request.id),
        encodedDefect: encodeDefect(cause),
      });
    }
  };
});
