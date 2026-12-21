/**
 * Handles retries of notebook writes using replies stored in SQLite.
 * @module
 */
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Clock, Duration, Effect, Function, PrimaryKey, Schema, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { type Rpc, RpcMiddleware } from "effect/rpc";
import { SqlClient } from "effect/sql";

import * as Json from "./Json.ts";

/**
 * Replays a successful write without repeating its effects.
 *
 * Run and execute retries return the latest run state. Other writes
 * return the original reply.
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
  // SAFETY: Each handler returns one value encoded by its RPC's success
  // schema. The codec must work without additional services. Retries must
  // match the original RPC tag and payload before decoding the reply.
  // updateRun replaces only a matching run and uses the same Run schema.
  // @ts-expect-error Middleware erases the link between the RPC and its result.
  const success: Schema.Codec<RpcMiddleware.SuccessValue, unknown> = rpc.successSchema;
  const codec = Schema.fromJsonString(Schema.toCodecJson(success));
  return {
    encode: Schema.encodeEffect(codec),
    decode: Schema.decodeUnknownEffect(codec),
  };
});

const encodeRun = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(Schemas.Run)));

/** Keeps the latest run available to retries even after its records are removed. */
export const updateRun = Effect.fnUntraced(function* (key: string, run: typeof Schemas.Run.Type) {
  const sql = yield* SqlClient.SqlClient;
  const reply = yield* Effect.orDie(encodeRun(run));
  // A key may already belong to a new request after the retry window.
  yield* sql`
    UPDATE host_receipts
    SET reply = ${reply}
    WHERE key = ${key}
      AND json_extract(reply, '$.id') = ${run.id}
      AND json_extract(reply, '$.runtime_id') = ${run.runtime_id}
  `;
});

/**
 * Commits each reply with its notebook changes.
 *
 * Share the lock with registration so the catalog sees changes in commit
 * order, including updates published after SQLite releases its connection.
 */
export const make = (writeLock: Semaphore.Semaphore) =>
  Effect.gen(function* () {
    const sql = (yield* SqlClient.SqlClient).withoutTransforms();
    const digest = yield* Digest.Digest;
    yield* Effect.orDie(sql`
      CREATE TABLE IF NOT EXISTS host_receipts (
        key TEXT PRIMARY KEY,
        request TEXT NOT NULL,
        reply TEXT NOT NULL,
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL
      )
    `);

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
                SELECT request, reply
                FROM host_receipts
                WHERE key = ${key}
                  AND expires > ${now}
              `;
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
                VALUES (
                  ${key}, ${requestHash}, ${encodedReply}, ${created}, ${created + retryWindowMs}
                )
              `;
              return reply;
            }),
          )
          .pipe(Semaphore.withPermit(writeLock), Effect.catchTag("SqlError", Effect.die));
      }),
    );
  });
