import { expect, it, vi } from "@effect/vitest";
import { Deferred, Effect, Exit, Stream } from "effect";

import * as Workspace from "../../src/platform/Workspace.ts";
import { makeNotebookEditor } from "../fake/VsCode.ts";

it.effect(
  "listens before reading the snapshot and stops when the consumer ends",
  () =>
    Effect.gen(function* () {
      const { notebook } = makeNotebookEditor("/test/a.py");
      const disposeOpen = vi.fn();
      const disposeClose = vi.fn();
      let open: ((doc: typeof notebook) => unknown) | undefined;
      let close: ((doc: typeof notebook) => unknown) | undefined;
      const events = yield* Workspace.makeNotebookLifecycle({
        onDidOpenNotebookDocument(listener) {
          open = listener;
          return { dispose: disposeOpen };
        },
        onDidCloseNotebookDocument(listener) {
          close = listener;
          return { dispose: disposeClose };
        },
        get notebookDocuments() {
          expect(open).toBeDefined();
          expect(close).toBeDefined();
          return [notebook];
        },
      });
      close?.(notebook);
      open?.(notebook);
      const result = yield* events.pipe(Stream.take(3), Stream.runCollect);
      expect(Array.from(result)).toEqual([
        { type: "opened", document: notebook },
        { type: "closed", document: notebook },
        { type: "opened", document: notebook },
      ]);
      expect(disposeOpen).toHaveBeenCalledOnce();
      expect(disposeClose).toHaveBeenCalledOnce();
    }),
);

it.effect("releases listeners if reading the initial documents fails", () =>
  Effect.gen(function* () {
    const disposeOpen = vi.fn();
    const disposeClose = vi.fn();
    const exit = yield* Effect.exit(
      Workspace.makeNotebookLifecycle({
        onDidOpenNotebookDocument: () => ({ dispose: disposeOpen }),
        onDidCloseNotebookDocument: () => ({ dispose: disposeClose }),
        get notebookDocuments(): never {
          throw new Error("snapshot unavailable");
        },
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(disposeOpen).toHaveBeenCalledOnce();
    expect(disposeClose).toHaveBeenCalledOnce();
  }),
);

it.effect(
  "interrupts a pending deserialize and releases the cancellation listener",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const serializer = yield* Workspace.makeNotebookSerializer({
        deserialize: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        serialize: () => Effect.succeed(new Uint8Array()),
      });
      const dispose = vi.fn();
      let cancel: (() => void) | undefined;
      const pending = Promise.resolve(
        serializer.deserializeNotebook(new Uint8Array(), {
          isCancellationRequested: false,
          onCancellationRequested(listener) {
            cancel = () => listener(undefined);
            return { dispose };
          },
        }),
      );
      const rejected = expect(pending).rejects.toBeDefined();
      yield* Deferred.await(started);
      cancel?.();
      yield* Deferred.await(interrupted);
      yield* Effect.promise(() => rejected);
      expect(dispose).toHaveBeenCalledOnce();
    }),
);
