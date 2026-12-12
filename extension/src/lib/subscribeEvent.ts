import { Effect, Queue, Stream } from "effect";
import type * as vscode from "vscode";

import { acquireDisposable } from "./acquireDisposable.ts";

/**
 * Returns a stream that buffers VS Code events as soon as the effect runs.
 *
 * Subscribe before starting an operation that can emit immediately. Each
 * subscription owns a listener and a queue until the caller's scope closes.
 */
export const subscribeEvent = Effect.fnUntraced(function* <A>(
  event: vscode.Event<A>,
) {
  const queue = yield* Effect.acquireRelease(
    Queue.unbounded<A>(),
    Queue.shutdown,
  );
  yield* acquireDisposable(() =>
    event((value) => Queue.offerUnsafe(queue, value)),
  );
  return Stream.fromQueue(queue);
});
