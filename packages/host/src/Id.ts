/**
 * Builds opaque IDs for objects created by the host.
 * @module
 */
import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";

/** Returns an opaque ID with the given prefix and 80 random bits encoded in Crockford Base32. */
export const make = Effect.fnUntraced(function* (prefix: string) {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(10);
  const bits = bytes.reduce((bits, byte) => (bits << 8n) | BigInt(byte), 0n);
  const characters = Array.from({ length: 16 }, (_, index) =>
    alphabet.charAt(Number((bits >> BigInt(5 * (15 - index))) & 31n)),
  );
  return `${prefix}_${characters.join("")}`;
});
