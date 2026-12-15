/**
 * Runs the notebook library in a Node or browser worker.
 * @module
 */
import { Effect } from "effect";
import type { RpcMessage } from "effect/rpc";
import { WorkerRunner } from "effect/workers";

import { layer } from "#runner";

import * as Library from "./internal/Library.ts";

const run = Effect.gen(function* () {
  const platform = yield* WorkerRunner.WorkerRunnerPlatform;
  const runner = yield* platform.start<
    RpcMessage.FromServerEncoded,
    RpcMessage.FromClientEncoded
  >();
  const library = yield* Library.make;
  yield* runner.run((port, message) => {
    if (message._tag === "Request") {
      return runner.send(port, Library.handleRequest(library, message));
    }
  });
});

void Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(layer)));
