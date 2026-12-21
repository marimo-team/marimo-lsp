/**
 * Identifies the source evaluated by a cell or scratch execution.
 * @module
 */
import { Schemas } from "@marimo-team/host-protocol";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

const encoder = new TextEncoder();

/** Returns the SHA-256 digest of the UTF-8 text as hexadecimal. */
export const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, encoder.encode(text));
});

/** Normalizes line endings to LF so cells and executions agree on the source fingerprint. */
export const identify = Effect.fnUntraced(function* (source: string) {
  const code = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const hash = yield* sha256(code);
  const fingerprint = Schemas.CodeFingerprint.make(`source-sha256:${hash}`);
  return { code, hash, fingerprint };
});
