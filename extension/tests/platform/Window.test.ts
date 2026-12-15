import { expect } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import { vi } from "vite-plus/test";

import * as Window from "../../src/platform/Window.ts";
import * as EffectTest from "../lib/EffectTest.ts";

vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => ({
  showQuickPick: vi.fn(),
  showInputBox: vi.fn(),
  createStatusBarItem: vi.fn(),
}));
vi.mock("vscode", () => ({
  window: api,
  StatusBarAlignment: { Right: 2 },
  CancellationTokenSource: class {
    readonly token = { isCancellationRequested: false, disposed: false };
    cancel() {
      this.token.isCancellationRequested = true;
    }
    dispose() {
      this.token.disposed = true;
    }
  },
}));

const it = EffectTest.make(Window.layer);

it.effect(
  "only cancels the prompt when its fiber is interrupted",
  Effect.fn(function* () {
    const window = yield* Window.Service;
    api.showQuickPick.mockResolvedValueOnce(undefined);
    expect(yield* window.showQuickPick([{ label: "One" }], {})).toEqual(
      Option.none(),
    );
    expect(api.showQuickPick.mock.lastCall?.[2]).toEqual({
      isCancellationRequested: false,
      disposed: true,
    });

    const started = Promise.withResolvers<void>();
    api.showInputBox.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const fiber = yield* window.showInputBox({}).pipe(Effect.forkChild);
    yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(fiber);
    expect(api.showInputBox.mock.lastCall?.[1]).toEqual({
      isCancellationRequested: true,
      disposed: true,
    });
  }),
);

it.effect(
  "updates one status item and disposes it when the scope closes",
  Effect.fn(function* () {
    const window = yield* Window.Service;
    const item = { show: vi.fn(), hide: vi.fn(), dispose: vi.fn() };
    api.createStatusBarItem.mockReturnValueOnce(item);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const update = yield* window.createStatusBarItem({
          id: "test",
          name: "Test",
          command: "test.select",
        });
        yield* update({ text: "Python", tooltip: "Select" });
        expect(item).toMatchObject({ text: "Python", tooltip: "Select" });
        expect(item.show).toHaveBeenCalledOnce();
        yield* update(undefined);
        expect(item.hide).toHaveBeenCalledOnce();
        expect(item.dispose).not.toHaveBeenCalled();
      }),
    );
    expect(item.dispose).toHaveBeenCalledOnce();
  }),
);
