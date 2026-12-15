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

it.effect(
  "delivers a valid reply before rejecting a malformed reply in the same read",
  Effect.fn(function* () {
    const replies: Framing.Message[] = [];
    const bytes = Buffer.concat([
      Framing.encode({ id: 1, result: null }),
      Buffer.from("Content-Length: 1\r\n\r\n{"),
    ]);
    yield* Stream.make(bytes).pipe(
      Framing.decode,
      Stream.runForEach((reply) => Effect.sync(() => replies.push(reply))),
      Effect.flip,
    );
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1, result: null }]);
  }),
);
