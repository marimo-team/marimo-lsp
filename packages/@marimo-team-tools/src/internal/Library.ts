/**
 * Loads the WebAssembly module and manages each library instance.
 * @module
 */
import { Effect, Schema } from "effect";
import { RpcMessage } from "effect/rpc";

import { wasmSource } from "#platform";

import init, { Library } from "../../rust/target/bindings/marimo_wasm.js";

// Concurrent layers share initialization. A failed load can be retried.
let ready: ReturnType<typeof init> | undefined;

/** Creates a library with its own analysis cache and frees it when the scope closes. */
export const make = Effect.acquireRelease(
  Effect.promise(async () => {
    ready ??= init({ module_or_path: wasmSource() }).catch((cause) => {
      ready = undefined;
      throw cause;
    });
    await ready;
    return new Library();
  }),
  (instance) => Effect.sync(() => instance.free()),
);

const encodeDefect = Schema.encodeSync(Schema.toCodecJson(Schema.Defect()));

/** Preserves typed codec errors and reports unexpected exceptions as defects. */
export function handleRequest(
  library: Library,
  request: RpcMessage.RequestEncoded,
): RpcMessage.ResponseExitEncoded {
  try {
    return {
      _tag: "Exit",
      requestId: request.id,
      exit: JSON.parse(library.call(JSON.stringify(request))),
    };
  } catch (cause) {
    return RpcMessage.ResponseExitDieEncoded({
      requestId: RpcMessage.RequestId(request.id),
      encodedDefect: encodeDefect(cause),
    });
  }
}
