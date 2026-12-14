import * as Vitest from "@effect/vitest";
import { Effect, Exit, Scope, Stream } from "effect";

import * as Scoped from "../../../src/platform/VsCode/Scoped.ts";

Vitest.it.effect(
  "reports pending requests as canceled when their provider closes",
  () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const runRequest = yield* Scoped.makeRequestRunner.pipe(
        Scope.provide(scope),
      );
      const pending = runRequest(
        {
          isCancellationRequested: false,
          onCancellationRequested: () => ({ dispose() {} }),
        },
        () => Effect.never,
      );
      const canceled = Vitest.expect(pending).rejects.toMatchObject({
        name: "Canceled",
        message: "Canceled",
      });

      yield* Scope.close(scope, Exit.void);
      yield* Effect.promise(() => canceled);
    }),
);

Vitest.it.effect(
  "buffers events emitted during registration and disposes once",
  () =>
    Effect.gen(function* () {
      const dispose = Vitest.vi.fn();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const events = yield* Scoped.subscribeEvent<number>((emit) => {
            emit(1);
            emit(2);
            return { dispose };
          });
          const received = yield* events.pipe(
            Stream.take(2),
            Stream.runCollect,
          );
          Vitest.expect(Array.from(received)).toEqual([1, 2]);
          Vitest.expect(dispose).not.toHaveBeenCalled();
        }),
      );
      Vitest.expect(dispose).toHaveBeenCalledOnce();
    }),
);

Vitest.it.effect("waits for asynchronous disposal on scope exit", () =>
  Effect.gen(function* () {
    let released = false;
    yield* Effect.scoped(
      Scoped.acquireDisposable(() => ({
        async dispose() {
          await Promise.resolve();
          released = true;
        },
      })),
    );
    Vitest.expect(released).toBe(true);
  }),
);

Vitest.it.effect("keeps changes emitted while reading the snapshot", () =>
  Effect.gen(function* () {
    let notify: (value: number) => void = () => {};
    const events = yield* Scoped.subscribeEvent<number>(
      (emit) => {
        notify = emit;
        return { dispose() {} };
      },
      () => {
        notify(1);
        return 2;
      },
    );
    notify(3);
    const received = yield* events.pipe(Stream.take(3), Stream.runCollect);
    Vitest.expect(Array.from(received)).toEqual([1, 2, 3]);
  }),
);
