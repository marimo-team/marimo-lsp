import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { expect } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { ChildProcess } from "effect/process";

import * as Protocol from "../../../src/lsp/client/Protocol.ts";
import * as Lsp from "../../../src/lsp/Lsp.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const server = NodePath.resolve(
  import.meta.dirname,
  "../../fixtures/lsp-burst.cjs",
);
const count = 128;
const it = EffectTest.make(
  Protocol.layer(
    ChildProcess.make(process.execPath, [server, String(count)]),
  ).pipe(Layer.provide(NodeServices.layer)),
);

it.live(
  "matches out-of-order replies and rejects only unanswered requests on disconnect",
  Effect.fn(function* () {
    const protocol = yield* Protocol.Service;
    const uris = Array.from({ length: count }, (_, i) => `file:///${i}.py`);
    // Send one frame larger than the pipe buffer in both directions.
    uris[0] = `file:///${"🐍".repeat(131072)}.py`;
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
  }),
);
