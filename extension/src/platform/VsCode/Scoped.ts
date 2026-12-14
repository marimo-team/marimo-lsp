/**
 * Manages VS Code registrations and event listeners in the caller's scope.
 * @module
 */
import { Effect, Queue, Scope, Stream } from "effect";
import type * as vscode from "vscode";

type Disposable = { dispose(): void | PromiseLike<void> };

/** Releases a VS Code registration when the caller's scope closes. */
export function acquireDisposable<T extends Disposable>(
  create: () => T,
): Effect.Effect<T, never, Scope.Scope> {
  return Effect.acquireRelease(Effect.sync(create), (resource) =>
    Effect.promise(async () => resource.dispose()),
  );
}

/**
 * Returns a stream that buffers VS Code events as soon as the effect runs.
 *
 * An optional snapshot is read after the listener is installed.
 * Subscribe before starting an operation that can emit immediately. Each
 * subscription owns a listener and a queue until the caller's scope closes.
 */
export const subscribeEvent = Effect.fnUntraced(function* <A>(
  event: vscode.Event<A>,
  snapshot?: () => A,
) {
  const queue = yield* Effect.acquireRelease(
    Queue.unbounded<A>(),
    Queue.shutdown,
  );
  yield* acquireDisposable(() =>
    event((value) => Queue.offerUnsafe(queue, value)),
  );
  if (snapshot) {
    Queue.offerUnsafe(queue, snapshot());
  }
  return Stream.fromQueue(queue);
});
