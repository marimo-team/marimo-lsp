/**
 * Runs the notebook library in a Node or browser worker.
 * @module
 */
import { Effect } from "effect";
import type { RpcMessage } from "effect/rpc";
import { WorkerRunner } from "effect/workers";

import { layer as runnerLayer } from "#runner";

import * as Library from "./internal/Library.ts";

const run = Effect.gen(function* () {
  const platform = yield* WorkerRunner.WorkerRunnerPlatform;
  const runner = yield* platform.start<
    RpcMessage.FromServerEncoded,
    RpcMessage.FromClientEncoded
  >();
  const handleRequest = yield* Library.makeHandler;
  yield* runner.run((port, message) =>
    message._tag === "Request" ? runner.send(port, handleRequest(message)) : undefined,
  );
});

void Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(runnerLayer)));
