/**
 * Manages VS Code registrations, requests, and event listeners in the caller's scope.
 * @module
 */
import { Effect, FiberSet, Queue, Scope, Stream } from "effect";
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

// VS Code recognizes cancellation when both the error name and message are "Canceled".
// https://github.com/microsoft/vscode/blob/main/src/vs/base/common/errors.ts#L198-L216
class CancellationError extends Error implements vscode.CancellationError {
  constructor() {
    super("Canceled");
    this.name = this.message;
  }
}

/**
 * Creates a runner for VS Code callbacks that return a promise.
 *
 * VS Code can cancel an individual request through its token. Closing the
 * scope interrupts every pending request started by this runner.
 */
export const makeRequestRunner = Effect.gen(function* () {
  const runPromise = yield* FiberSet.makeRuntimePromise();
  const scopeSignal = yield* Effect.abortSignal;

  return async function runRequest<A>(
    token: vscode.CancellationToken,
    request: () => Effect.Effect<A, Error>,
  ) {
    if (token.isCancellationRequested) {
      throw new CancellationError();
    }

    const controller = new AbortController();
    const listener = token.onCancellationRequested(() => controller.abort());

    try {
      return await runPromise(Effect.suspend(request), {
        signal: controller.signal,
      });
    } catch (error) {
      // VS Code logs other rejections as provider failures.
      if (controller.signal.aborted || scopeSignal.aborted) {
        throw new CancellationError();
      }
      throw error;
    } finally {
      listener.dispose();
    }
  };
});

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
