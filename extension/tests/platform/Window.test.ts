import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";

import * as Window from "../../src/platform/Window.ts";
import { EventEmitter } from "../fake/VsCode/EventEmitter.ts";

it.effect(
  "dismissal returns None and only interruption cancels the prompt",
  Effect.fn(function* () {
    const events: string[] = [];
    const prompt = Window.makePrompt(
      Effect.sync(() => {
        const canceled = new EventEmitter<void>();
        return {
          token: {
            isCancellationRequested: false,
            onCancellationRequested: canceled.event,
          },
          cancel: () => canceled.fire(),
          dispose: () => {
            canceled.dispose();
            events.push("dispose");
          },
        };
      }),
    );

    const dismissed = yield* prompt((token) => {
      token.onCancellationRequested(() => events.push("cancel"));
      return Promise.resolve(undefined);
    });
    expect(dismissed).toEqual(Option.none());
    expect(events).toEqual(["dispose"]);

    const started = Promise.withResolvers<void>();
    const pending = prompt(
      (token) =>
        new Promise<void>((resolve) => {
          token.onCancellationRequested(() => {
            events.push("cancel");
            resolve();
          });
          started.resolve();
        }),
    );
    const fiber = yield* Effect.forkChild(pending);
    yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(fiber);
    expect(events).toEqual(["dispose", "cancel", "dispose"]);
  }),
);
