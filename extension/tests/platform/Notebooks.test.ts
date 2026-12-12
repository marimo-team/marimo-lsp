import * as Vitest from "@effect/vitest";
import { Deferred, Effect } from "effect";

import { makeRendererMessaging } from "../../src/platform/Notebooks.ts";
import * as VsCode from "../../src/platform/VsCode.ts";
import * as Fake from "../fake/VsCode.ts";
import * as EffectTest from "../lib/EffectTest.ts";

Vitest.it.effect(
  "distinguishes an unavailable renderer from a rejected send",
  () =>
    Effect.gen(function* () {
      const cause = new Error("transport closed");
      const channel = makeRendererMessaging({
        postMessage: Vitest.vi
          .fn()
          .mockResolvedValueOnce(false)
          .mockRejectedValueOnce(cause),
        onDidReceiveMessage: Vitest.vi.fn(),
      });
      const send = channel.postMessage(
        {},
        Fake.makeNotebookEditor("/test/notebook.py"),
      );
      Vitest.expect((yield* Effect.flip(send)).reason).toEqual({
        _tag: "NotDelivered",
      });
      Vitest.expect((yield* Effect.flip(send)).reason).toEqual({
        _tag: "Rejected",
        cause,
      });
    }),
);

Vitest.it.effect(
  "registers the listener only for the lifetime of the subscription",
  () =>
    Effect.gen(function* () {
      const dispose = Vitest.vi.fn();
      const onDidReceiveMessage = Vitest.vi.fn(() => ({ dispose }));
      const channel = makeRendererMessaging({
        postMessage: Vitest.vi.fn(),
        onDidReceiveMessage,
      });
      Vitest.expect(onDidReceiveMessage).not.toHaveBeenCalled();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.asVoid(channel.subscribeMessages);
          Vitest.expect(onDidReceiveMessage).toHaveBeenCalledOnce();
          Vitest.expect(dispose).not.toHaveBeenCalled();
        }),
      );
      Vitest.expect(dispose).toHaveBeenCalledOnce();
    }),
);

EffectTest.make(Fake.layer).effect(
  "deselecting a document only stops that document's work",
  () =>
    Effect.gen(function* () {
      const code = yield* VsCode.Service;
      const fake = yield* Fake.Service;
      const first = Fake.makeNotebookEditor("/test/first.py").notebook;
      const second = Fake.makeNotebookEditor("/test/second.py").notebook;
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const selected = Vitest.vi.fn();
      const released = Vitest.vi.fn();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* code.notebooks.registerController({
            id: "controller",
            notebookType: first.notebookType,
            label: "test",
            description: "",
            supportedLanguages: ["python"],
            execute: () => Effect.void,
            interrupt: () => Effect.void,
            onSelected: (doc) =>
              Effect.gen(function* () {
                selected(doc);
                if (doc === second) yield* Deferred.succeed(started, undefined);
                return yield* Effect.never;
              }).pipe(
                Effect.ensuring(
                  Effect.gen(function* () {
                    released(doc);
                    if (doc === first)
                      yield* Deferred.succeed(stopped, undefined);
                  }),
                ),
              ),
          });
          yield* fake.selectNotebookController("controller", first, true);
          yield* fake.selectNotebookController("controller", first, true);
          yield* fake.selectNotebookController("controller", second, true);
          yield* Deferred.await(started);
          yield* fake.selectNotebookController("controller", first, false);
          yield* Deferred.await(stopped);
          Vitest.expect(selected).toHaveBeenCalledTimes(2);
          Vitest.expect(released).toHaveBeenCalledOnce();
          Vitest.expect(released).toHaveBeenCalledWith(first);
        }),
      );
      Vitest.expect(released).toHaveBeenCalledTimes(2);
      Vitest.expect(released).toHaveBeenCalledWith(second);
    }),
);
