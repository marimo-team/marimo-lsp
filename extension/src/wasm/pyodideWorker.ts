/**
 * Runs the bundled Python library on a worker thread until the extension closes.
 *
 * @module
 */
import * as NodeFs from "node:fs/promises";
import * as NodeUrl from "node:url";

import { NodeWorkerRunner } from "@effect/platform-node";
import { Data, Effect, Schema } from "effect";
import { RpcMessage } from "effect/rpc";
import { WorkerRunner } from "effect/workers";
import type * as Pyodide from "pyodide";

interface PythonModule {
  readonly call: (request: string) => string;
  readonly destroy: () => void;
}

const loadHandlers = Effect.promise(async (): Promise<PythonModule> => {
  const bundle = new URL("../bundled/wasm/", import.meta.url);
  const { loadPyodide }: typeof Pyodide = await import(
    new URL("pyodide.mjs", bundle).href
  );
  const pyodide = await loadPyodide({
    indexURL: NodeUrl.fileURLToPath(bundle),
  });

  const archive = await NodeFs.readFile(new URL("site-packages.zip", bundle));
  const extractDir: string = pyodide.runPython(
    'import sysconfig\nsysconfig.get_path("purelib")',
  );

  // Pyodide rejects Node's Buffer. Use a Uint8Array view over the same bytes.
  pyodide.unpackArchive(
    new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength),
    "zip",
    { extractDir },
  );

  return pyodide.pyimport("marimo_lsp.rpc");
});

const { Exit } = Data.taggedEnum<RpcMessage.FromServerEncoded>();
const encodeDefect = Schema.encodeSync(Schema.toCodecJson(Schema.Defect()));

const run = Effect.gen(function* () {
  const platform = yield* WorkerRunner.WorkerRunnerPlatform;
  const runner = yield* platform.start<
    RpcMessage.FromServerEncoded,
    RpcMessage.FromClientEncoded
  >();

  const handlers = yield* Effect.acquireRelease(loadHandlers, (module) =>
    Effect.sync(() => module.destroy()),
  );

  yield* runner.run((port, message) => {
    if (message._tag !== "Request") {
      return Effect.void;
    }

    const requestId = RpcMessage.RequestId(message.id);

    try {
      // Python already encodes the exit. RpcClient decodes it with the RPC schema.
      const exit = JSON.parse(handlers.call(JSON.stringify(message)));
      return runner.send(port, Exit({ requestId, exit }));
    } catch (cause) {
      const encodedDefect = encodeDefect(cause);
      return runner.send(
        port,
        RpcMessage.ResponseExitDieEncoded({ requestId, encodedDefect }),
      );
    }
  });
});

void run.pipe(
  Effect.scoped,
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
  Effect.provide(NodeWorkerRunner.layer),
  Effect.runPromise,
);
