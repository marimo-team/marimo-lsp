import { expect, it } from "@effect/vitest";
import { Effect, Layer, Logger } from "effect";

import * as Main from "../src/Main.ts";
import * as Debug from "../src/platform/Debug.ts";
import * as Environments from "../src/python/Environments.ts";
import * as Telemetry from "../src/telemetry/Telemetry.ts";
import * as ExtensionContext from "./fake/ExtensionContext.ts";
import * as FakeTelemetry from "./fake/Telemetry.ts";
import * as VsCode from "./fake/VsCode.ts";

it.effect("routes command registration logs through the extension logger", () =>
  Effect.gen(function* () {
    const messages: unknown[] = [];
    const code = VsCode.layerWith(
      {},
      {
        commands: { register: () => Effect.logWarning("registering command") },
      },
    );
    yield* Layer.build(
      Main.bindings.pipe(
        Layer.updateService(Telemetry.Service, (telemetry) => ({
          ...telemetry,
          errorLogger: Logger.make(({ message }) => messages.push(message)),
        })),
        Layer.provide([
          code,
          Layer.mock(Debug.Service, {}),
          Environments.layer,
          FakeTelemetry.layer,
          ExtensionContext.layer,
        ]),
      ),
    );
    expect(messages).toContainEqual(["registering command"]);
  }),
);
