import * as NodeBuffer from "node:buffer";

import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";

import * as Framing from "../../../../src/lsp/client/Protocol/Framing.ts";

it.effect(
  "reads split headers, split UTF-8 characters and consecutive LSP messages",
  Effect.fn(function* () {
    const first = Framing.encodeSync({ id: 1, result: "🐍" });
    const second = Framing.encodeSync({ id: 2, result: null });
    const splitOffset = first.indexOf("🐍") + 1;
    const messages = yield* Stream.make(
      first.subarray(0, 5),
      first.subarray(5, splitOffset),
      first.subarray(splitOffset, splitOffset + 1),
      NodeBuffer.Buffer.concat([first.subarray(splitOffset + 1), second]),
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
    const replies: Framing.IncomingMessage[] = [];
    const bytes = NodeBuffer.Buffer.concat([
      Framing.encodeSync({ id: 1, result: null }),
      NodeBuffer.Buffer.from("Content-Length: 1\r\n\r\n{"),
    ]);
    yield* Stream.make(bytes).pipe(
      Framing.decode,
      Stream.runForEach((reply) => Effect.sync(() => replies.push(reply))),
      Effect.flip,
    );
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1, result: null }]);
  }),
);
