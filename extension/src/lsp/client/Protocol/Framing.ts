/**
 * Reads and writes JSON-RPC messages using LSP Content-Length headers.
 * @module
 */
import * as NodeBuffer from "node:buffer";

import { Data, Effect, Schema, Stream } from "effect";

const headerSeparator = "\r\n\r\n";
const contentLengthHeader = /^Content-Length:[ \t]*(\d+)[ \t]*$/im;
// Bound the bytes we retain and rescan if a server writes logs to stdout.
// This includes the separator and leaves the message body unrestricted.
const maxHeaderBytes = 8 * 1024;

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
/** Checks the error payload after the client has matched the response ID. */
export const isResponseError = Schema.is(ResponseError);

// Leave both payloads untyped so a malformed reply only fails its own request.
const Response = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.NullOr(RequestId),
  method: Schema.optionalKey(Schema.Never),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
});
/** A server reply whose ID is null if the server could not identify the request. */
export type Response = typeof Response.Type;

// Requests have an ID. Notifications omit it.
const Call = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  method: Schema.String,
  id: Schema.optionalKey(RequestId),
  params: Schema.optionalKey(Schema.Unknown),
});

const IncomingMessage = Schema.Union([Call, Response]);
/** A server request, notification, or response with its payload still untyped. */
export type IncomingMessage = typeof IncomingMessage.Type;

const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(IncomingMessage),
);

/** A reply to a server request carries either a result or an error. */
export type OutgoingResponse =
  | { id: string | number; result: unknown }
  | { id: string | number; error: ResponseError };

type OutgoingMessage =
  | OutgoingResponse
  | { method: string; id?: number; params?: unknown };

/**
 * Adds the JSON-RPC version and prefixes the message with its UTF-8 byte length.
 *
 * Throws if the payload cannot be serialized as JSON.
 */
export function encodeSync(message: OutgoingMessage) {
  const json = JSON.stringify({ jsonrpc: "2.0", ...message });
  const header = `Content-Length: ${NodeBuffer.Buffer.byteLength(json)}`;
  return NodeBuffer.Buffer.from(header + headerSeparator + json);
}

class InvalidHeaderError extends Data.TaggedError(
  "Framing.InvalidHeaderError",
) {
  override readonly message = `Expected a valid Content-Length header within ${maxHeaderBytes} bytes.`;
}

// A read can end inside a header or even in the middle of a UTF-8 character.
// Keep the unfinished frame as bytes until we can read its entire body.
const splitFrames = Stream.mapAccum(
  () => ({ parts: new Array<Uint8Array>(), bytesNeeded: 0 }),
  (pending, chunk: Uint8Array) => {
    // Once we know the length, avoid copying a large body on every read.
    pending.parts.push(chunk);
    if (chunk.length < pending.bytesNeeded) {
      pending.bytesNeeded -= chunk.length;
      return [pending, []] as const;
    }

    let buffer = NodeBuffer.Buffer.concat(pending.parts);
    let bytesNeeded = 0;
    const messages: Effect.Effect<
      IncomingMessage,
      Schema.SchemaError | InvalidHeaderError
    >[] = [];

    while (buffer.length > 0) {
      const headerEnd = buffer
        .subarray(0, maxHeaderBytes)
        .indexOf(headerSeparator);
      if (headerEnd === -1) {
        if (buffer.length >= maxHeaderBytes) {
          messages.push(Effect.fail(new InvalidHeaderError()));
        }
        break;
      }

      const header = buffer.toString("ascii", 0, headerEnd);
      const contentLength = Number(contentLengthHeader.exec(header)?.[1]);
      if (!Number.isSafeInteger(contentLength)) {
        messages.push(Effect.fail(new InvalidHeaderError()));
        break;
      }

      const bodyStart = headerEnd + headerSeparator.length;
      const bodyEnd = bodyStart + contentLength;
      if (bodyEnd > buffer.length) {
        bytesNeeded = bodyEnd - buffer.length;
        break;
      }

      const json = buffer.toString("utf8", bodyStart, bodyEnd);
      messages.push(decodeMessage(json));
      buffer = buffer.subarray(bodyEnd);
    }

    const parts = buffer.length > 0 ? [buffer] : [];
    return [{ parts, bytesNeeded }, messages] as const;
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
