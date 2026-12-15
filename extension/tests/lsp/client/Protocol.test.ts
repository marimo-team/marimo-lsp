import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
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
  "matches out-of-order replies and rejects only unanswered requests on disconnect",
  Effect.fn(function* () {
    const protocol = yield* Protocol.Service;
    const uris = Array.from(
      { length: requestCount },
      (_, i) => `file:///${i}.py`,
    );
    // The server replies to even lines in reverse order. Make the last even
    // request and its reply larger than the pipe buffer.
    uris[requestCount - 2] = `file:///${"🐍".repeat(131072)}.py`;
    const results = yield* Effect.forEach(
      uris,
      (uri, line) =>
        protocol
          .request("textDocument/hover", {
            textDocument: { uri },
            position: { line, character: 0 },
          })
          .pipe(
            Effect.match({
              onSuccess: (hover) => hover?.contents,
              onFailure: (error) => error.code,
            }),
          ),
      { concurrency: "unbounded" },
    );
    expect(results).toEqual(
      uris.map((uri, i) =>
        i % 2 === 0 ? uri : Lsp.ErrorCodes.PendingResponseRejected,
      ),
    );
  }, Effect.provide(protocolLayer)),
);
