/**
 * Builds opaque IDs for objects created by the host.
 * @module
 */
import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";

/** Encodes the first ten bytes in Crockford Base32 with the given prefix. */
export const from = (prefix: string, bytes: Uint8Array): string => {
  const bits = bytes.subarray(0, 10).reduce((bits, byte) => (bits << 8n) | BigInt(byte), 0n);
  const characters = Array.from({ length: 16 }, (_, index) =>
    alphabet.charAt(Number((bits >> BigInt(5 * (15 - index))) & 31n)),
  );
  return `${prefix}_${characters.join("")}`;
};

/** Returns an opaque ID with 80 random bits. */
export const make = Effect.fnUntraced(function* (prefix: string) {
  const random = yield* SecureRandom.SecureRandom;
  return from(prefix, yield* random.randomBytes(10));
});
