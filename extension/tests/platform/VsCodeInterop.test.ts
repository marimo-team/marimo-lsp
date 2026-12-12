import * as Vitest from "@effect/vitest";
import { Cause, Effect, Stream } from "effect";

import * as VsCodeInterop from "../../src/platform/VsCodeInterop.ts";

const canceled = () => {
  const error = new Error("Canceled");
  error.name = "Canceled";
  return error;
};

Vitest.describe("isExpectedCancellation", () => {
  Vitest.it("accepts interruptions and canceled failures or defects", () => {
    Vitest.expect(VsCodeInterop.isExpectedCancellation(Cause.interrupt())).toBe(
      true,
    );
    Vitest.expect(
      VsCodeInterop.isExpectedCancellation(Cause.fail(canceled())),
    ).toBe(true);
    Vitest.expect(
      VsCodeInterop.isExpectedCancellation(Cause.die(canceled())),
    ).toBe(true);
  });

  Vitest.it("rejects empty causes and ordinary failures", () => {
    Vitest.expect(VsCodeInterop.isExpectedCancellation(Cause.empty)).toBe(
      false,
    );
    Vitest.expect(
      VsCodeInterop.isExpectedCancellation(Cause.fail(new Error("boom"))),
    ).toBe(false);
    Vitest.expect(
      VsCodeInterop.isExpectedCancellation(Cause.die(new Error("boom"))),
    ).toBe(false);
  });

  Vitest.it("does not suppress a real failure mixed with cancellation", () => {
    const cause = Cause.fromReasons([
      Cause.makeInterruptReason(),
      Cause.makeDieReason(canceled()),
      Cause.makeFailReason(new Error("boom")),
    ]);

    Vitest.expect(VsCodeInterop.isExpectedCancellation(cause)).toBe(false);
  });
});

Vitest.it.effect(
  "buffers events emitted during registration and disposes once",
  () =>
    Effect.gen(function* () {
      const dispose = Vitest.vi.fn();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const events = yield* VsCodeInterop.subscribeEvent<number>((emit) => {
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
      VsCodeInterop.acquireDisposable(() => ({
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
    const events = yield* VsCodeInterop.subscribeEvent<number>(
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
