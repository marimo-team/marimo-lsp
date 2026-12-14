/**
 * Runs cancellable VS Code requests in the provider’s scope.
 * @module
 */
import { Effect, FiberSet } from "effect";
import type * as vscode from "vscode";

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
export const makeRunner = Effect.gen(function* () {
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
