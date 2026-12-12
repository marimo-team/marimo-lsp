/**
 * Adapts VS Code events, disposables and cancellation to Effect.
 *
 * @module
 */
import { Cause, Effect, Queue, Scope, Stream } from "effect";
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

const isCanceledError = (value: unknown): boolean =>
  value instanceof Error && value.name === "Canceled";

/**
 * Returns whether every reason in a non-empty cause is expected cancellation
 * control flow. A cause that also contains a real failure is never suppressed.
 */
export function isExpectedCancellation(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => {
      if (Cause.isInterruptReason(reason)) {
        return true;
      }
      if (Cause.isFailReason(reason)) {
        return isCanceledError(reason.error);
      }
      if (Cause.isDieReason(reason)) {
        return isCanceledError(reason.defect);
      }
      return false;
    })
  );
}
