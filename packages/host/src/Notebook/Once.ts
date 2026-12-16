/**
 * Handles retries of notebook writes using replies stored in SQLite.
 * @module
 */
import * as Problems from "@marimo-team/host-protocol/Problems";
import { Clock, Duration, Effect, Function, Layer, PrimaryKey, Schema, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { type Rpc, RpcMiddleware } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Json from "./Json.ts";

/**
 * Returns the original reply when a client retries a successful write.
 *
 * Each key identifies one request across all notebooks on the host.
 * The five-minute retry window starts when the host records the reply.
 * During that window, reusing a key for a different operation or payload
 * fails with `ConflictProblem`. Afterward the host treats the request as new.
 *
 * A failed write reserves no key. An empty key or a key longer than
 * 256 characters fails with `InvalidRequestProblem`.
 */
export class Once extends RpcMiddleware.Service<Once>()("@marimo/host/Notebook/Once", {
  error: Schema.Union([Problems.ConflictProblem, Problems.InvalidRequestProblem]),
}) {}

const retryWindowMs = Duration.toMillis(Duration.minutes(5));
const maxKeyLength = 256;

const encoder = new TextEncoder();

/** Builds one JSON codec per RPC for storing and replaying successful replies. */
const getReplyCodec = Function.memoize((rpc: Rpc.AnyWithProps) => {
  // SAFETY: `Once` only encodes the result of this RPC's own handler. It
  // decodes a stored reply only after matching the hash of the RPC tag and
  // payload, so reusing a key cannot select another RPC's reply.
  // Every RPC wrapped by `Once` must return a single value whose schema
  // needs no services to encode or decode. Keep streams outside `Once`.
  // @ts-expect-error Middleware erases the link between the RPC and its result.
  const success: Schema.Codec<RpcMiddleware.SuccessValue, unknown> = rpc.successSchema;
  const codec = Schema.fromJsonString(Schema.toCodecJson(success));
  return {
    encode: Schema.encodeEffect(codec),
    decode: Schema.decodeUnknownEffect(codec),
  };
});

/** Commits the reply in the same transaction as the notebook changes. */
export const layer = Layer.effect(
  Once,
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const digest = yield* Digest.Digest;
    // The SQL client releases the connection before afterCommit finishes.
    // Hold the lock through publication so readers see writes in commit order.
    const writeLock = yield* Semaphore.make(1);
    yield* Effect.orDie(sql`
      CREATE TABLE IF NOT EXISTS host_receipts (
        key TEXT PRIMARY KEY,
        request TEXT NOT NULL,
        reply TEXT NOT NULL,
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL
      )`);

    return Once.of(
      Effect.fnUntraced(function* (handleRequest, options) {
        if (!PrimaryKey.isPrimaryKey(options.payload)) {
          return yield* Effect.die(new Error("Once requires an RPC with a primary key."));
        }
        const key = PrimaryKey.value(options.payload);
        if (key === "") {
          return yield* new Problems.InvalidRequestProblem({
            detail: "Request key is required.",
          });
        }
        if (key.length > maxKeyLength) {
          return yield* new Problems.InvalidRequestProblem({
            detail: `Request key must be at most ${maxKeyLength} characters.`,
          });
        }
        const codec = getReplyCodec(options.rpc);
        const requestHash = yield* digest.digestHex(
          Digest.sha256,
          encoder.encode(JSON.stringify([options.rpc._tag, options.payload], Json.sortKeys)),
        );
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const rows = yield* sql<{ request: string; reply: string }>`
                SELECT request, reply FROM host_receipts
                WHERE key = ${key} AND expires > ${now}`;
              const receipt = rows[0];
              if (receipt !== undefined) {
                if (receipt.request !== requestHash) {
                  return yield* new Problems.ConflictProblem({
                    detail: `Request key ${key} was used for another request.`,
                  });
                }
                return yield* Effect.orDie(codec.decode(receipt.reply));
              }
              const reply = yield* handleRequest;
              const encodedReply = yield* Effect.orDie(codec.encode(reply));
              const created = yield* Clock.currentTimeMillis;
              yield* sql`DELETE FROM host_receipts WHERE expires <= ${created}`;
              yield* sql`
                INSERT INTO host_receipts (key, request, reply, created, expires)
                VALUES (${key}, ${requestHash}, ${encodedReply}, ${created}, ${created + retryWindowMs})`;
              return reply;
            }),
          )
          .pipe((effect) => writeLock.withPermit(effect), Effect.catchTag("SqlError", Effect.die));
      }),
    );
  }),
);
