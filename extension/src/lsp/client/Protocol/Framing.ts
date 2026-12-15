/**
 * Reads and writes JSON-RPC messages using LSP Content-Length headers.
 * @module
 */
import * as NodeBuffer from "node:buffer";

import { Data, Effect, Schema, Stream } from "effect";

const RequestId = Schema.Union([Schema.String, Schema.Number]);

/** Checks the parameters of a `$/cancelRequest` notification. */
export const isCancelParams = Schema.is(Schema.Struct({ id: RequestId }));

const ResponseError = Schema.Struct({
  code: Schema.Number,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
});
/** Describes a failed request, including any method-specific error data. */
export type ResponseError = typeof ResponseError.Type;

// Check for exactly one of result or error after matching the ID. A malformed
// reply can then fail just its own request while other requests continue.
const Response = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.NullOr(RequestId),
  method: Schema.optionalKey(Schema.Never),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(ResponseError),
});
/** A server reply whose ID is null if the server could not identify the request. */
export type Response = typeof Response.Type;

const IncomingMessage = Schema.Union([
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    method: Schema.String,
    id: Schema.optionalKey(RequestId),
    params: Schema.optionalKey(Schema.Unknown),
  }),
  Response,
]);
/** A server request, notification, or response with its payload still untyped. */
export type IncomingMessage = typeof IncomingMessage.Type;

const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(IncomingMessage),
);

type OutgoingMessage =
  | Omit<Response, "jsonrpc">
  | { method: string; id?: number; params?: unknown };

/**
 * Adds the JSON-RPC version and prefixes the message with its UTF-8 byte length.
 *
 * Throws if the payload cannot be serialized as JSON.
 */
export function encodeSync(message: OutgoingMessage) {
  const json = JSON.stringify({ jsonrpc: "2.0", ...message });
  return NodeBuffer.Buffer.from(
    `Content-Length: ${NodeBuffer.Buffer.byteLength(json)}\r\n\r\n${json}`,
  );
}

class InvalidHeaderError extends Data.TaggedError(
  "Framing.InvalidHeaderError",
) {
  override readonly message = "Expected a valid Content-Length header.";
}

// A read can end anywhere, even inside a UTF-8 character. Keep the raw bytes
// until the whole body arrives to avoid copying it on every read.
const splitFrames = Stream.mapAccum(
  () => ({ parts: new Array<Uint8Array>(), remaining: 0 }),
  (pending, bytes: Uint8Array) => {
    const messages: Effect.Effect<
      IncomingMessage,
      Schema.SchemaError | InvalidHeaderError
    >[] = [];
    pending.parts.push(bytes);
    pending.remaining -= bytes.length;
    if (pending.remaining > 0) return [pending, messages] as const;
    let buffer = NodeBuffer.Buffer.concat(pending.parts);
    pending.parts.length = 0;
    pending.remaining = 0;
    while (buffer.length > 0) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const match = /^Content-Length:[ \t]*(\d+)[ \t]*$/im.exec(
        buffer.toString("ascii", 0, headerEnd),
      );
      const contentLength = Number(match?.[1]);
      if (!Number.isSafeInteger(contentLength)) {
        messages.push(Effect.fail(new InvalidHeaderError()));
        break;
      }
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (bodyEnd > buffer.length) {
        pending.remaining = bodyEnd - buffer.length;
        break;
      }
      messages.push(decodeMessage(buffer.toString("utf8", bodyStart, bodyEnd)));
      buffer = buffer.subarray(bodyEnd);
    }
    if (buffer.length) pending.parts.push(buffer);
    return [pending, messages] as const;
  },
);

/**
 * Decodes complete messages in order, even when a read spans multiple frames.
 *
 * An invalid header or message fails the stream after earlier messages from
 * the same read have been delivered. An incomplete final frame is discarded.
 */
export const decode = <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
  stream.pipe(splitFrames, Stream.flattenEffect);
