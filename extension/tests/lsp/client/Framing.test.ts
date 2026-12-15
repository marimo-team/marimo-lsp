import { Buffer } from "node:buffer";

import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";

import * as Framing from "../../../src/lsp/client/Framing.ts";

it.effect(
  "reads split headers, split UTF-8 characters and consecutive LSP messages",
  Effect.fn(function* () {
    const first = Framing.encode({ id: 1, result: "🐍" });
    const second = Framing.encode({ id: 2, result: null });
    const split = first.indexOf("🐍") + 1;
    const messages = yield* Stream.make(
      first.subarray(0, 5),
      first.subarray(5, split),
      first.subarray(split, split + 1),
      Buffer.concat([first.subarray(split + 1), second]),
    ).pipe(Framing.decode, Stream.runCollect);
    expect(messages).toEqual([
      { jsonrpc: "2.0", id: 1, result: "🐍" },
      { jsonrpc: "2.0", id: 2, result: null },
    ]);
  }),
);
