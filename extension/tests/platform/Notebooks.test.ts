import * as Vitest from "@effect/vitest";
import { Effect } from "effect";

import { makeRendererMessaging } from "../../src/platform/Notebooks.ts";
import { makeNotebookEditor } from "../fake/VsCode.ts";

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
        makeNotebookEditor("/test/notebook.py"),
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
