import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Array, Effect } from "effect";
import { ChildProcess } from "effect/process";

import * as Protocol from "../../../src/lsp/client/Protocol.ts";
import * as Lsp from "../../../src/lsp/Lsp.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const serverPath = NodePath.resolve(
  import.meta.dirname,
  "../../fixtures/lsp-burst.cjs",
);
const requestCount = 2000;
const protocolLayer = Protocol.layer(
  ChildProcess.make(process.execPath, [serverPath, String(requestCount)]),
);
const it = EffectTest.make(NodeServices.layer);

it.live(
  "signals disconnection even when the scope closes immediately",
  Effect.fn(function* () {
    const closed = yield* Protocol.Service.pipe(
      Effect.map((protocol) => protocol.closed),
      Effect.provide(protocolLayer),
    );
    yield* closed;
  }),
);

it.live(
  "isolates a malformed error and matches out-of-order replies before disconnect",
  Effect.fn(function* () {
    const protocol = yield* Protocol.Service;
    yield* Effect.forEach(
      Array.range(0, requestCount - 1),
      Effect.fnUntraced(function* (line) {
        // Make the last even request and its reply larger than the pipe buffer.
        const name = line === requestCount - 2 ? "🐍".repeat(131072) : line;
        const uri = `file:///${name}.py`;
        const hover = protocol.request("textDocument/hover", {
          textDocument: { uri },
          position: { line, character: 0 },
        });
        if (line === 1) {
          expect((yield* Effect.flip(hover)).code).toBe(
            Lsp.ErrorCodes.MessageReadError,
          );
        } else if (line % 2 === 0) {
          expect((yield* hover)?.contents).toBe(uri);
        } else {
          expect((yield* Effect.flip(hover)).code).toBe(
            Lsp.ErrorCodes.PendingResponseRejected,
          );
        }
      }),
      { concurrency: "unbounded", discard: true },
    );
  }, Effect.provide(protocolLayer)),
);
