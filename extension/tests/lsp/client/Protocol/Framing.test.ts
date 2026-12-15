import * as NodeBuffer from "node:buffer";

import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";

import * as Framing from "../../../../src/lsp/client/Protocol/Framing.ts";

it.effect(
  "rejects a header that reaches 8 KiB without a separator",
  Effect.fn(function* () {
    const chunk = NodeBuffer.Buffer.alloc(4096, "x");
    const error = yield* Stream.make(chunk, chunk).pipe(
      Framing.decode,
      Stream.runDrain,
      Effect.flip,
    );
    expect(error._tag).toBe("Framing.InvalidHeaderError");
  }),
);

it.effect(
  "reads split headers, split UTF-8 characters and consecutive LSP messages",
  Effect.fn(function* () {
    const first = Framing.encodeSync({ id: 1, result: "🐍" });
    const second = Framing.encodeSync({ id: 2, result: null });
    const bytes = NodeBuffer.Buffer.concat([first, second]);
    const emojiStart = bytes.indexOf("🐍");
    // Split the header, then split the emoji across three reads. The last
    // read finishes the first message and contains the entire second one.
    const messages = yield* Stream.make(
      bytes.subarray(0, 5),
      bytes.subarray(5, emojiStart + 1),
      bytes.subarray(emojiStart + 1, emojiStart + 2),
      bytes.subarray(emojiStart + 2),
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
