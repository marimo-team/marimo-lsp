/**
 * Runs VS Code callbacks in the scope of their registration.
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

/** Interrupts pending callbacks on disposal and reports cancellation to VS Code. */
export const makeScopedRunner = Effect.fnUntraced(function* <R = never>() {
  const runPromise = yield* FiberSet.makeRuntimePromise<R>();
  const scopeSignal = yield* Effect.abortSignal;

  return async function run<A, E>(
    effect: Effect.Effect<A, E, R>,
    signal?: AbortSignal,
  ) {
    try {
      return await runPromise(effect, { signal });
    } catch (error) {
      // VS Code logs other rejections as failures.
      if (signal?.aborted || scopeSignal.aborted) throw new CancellationError();
      throw error;
    }
  };
});

/** Also stops individual requests when VS Code cancels their token. */
export const makeRunner = Effect.gen(function* () {
  const run = yield* makeScopedRunner();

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
      return await run(Effect.suspend(request), controller.signal);
    } finally {
      listener.dispose();
    }
  };
});
