/**
 * Frames LSP messages on a byte stream using Content-Length.
 * @module
 */
import { Buffer } from "node:buffer";

import { Data, Effect, Schema, Stream } from "effect";

const Id = Schema.Union([Schema.String, Schema.Number]);
export const isCancellation = Schema.is(Schema.Struct({ id: Id }));

const ResponseError = Schema.Struct({
  code: Schema.Number,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
});
export type ResponseError = typeof ResponseError.Type;

const Response = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.NullOr(Id),
  method: Schema.optionalKey(Schema.Never),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(ResponseError),
});
export type Response = typeof Response.Type;

const Message = Schema.Union([
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    method: Schema.String,
    id: Schema.optionalKey(Id),
    params: Schema.optionalKey(Schema.Unknown),
  }),
  Response,
]);
export type Message = typeof Message.Type;

const parse = Schema.decodeEffect(Schema.fromJsonString(Message));

export type Outgoing =
  | Omit<Response, "jsonrpc">
  | { method: string; id?: number; params?: unknown };

/** Encodes a JSON-RPC message with its UTF-8 byte length. */
export function encode(message: Outgoing) {
  const json = JSON.stringify({ jsonrpc: "2.0", ...message });
  return Buffer.from(
    `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`,
  );
}

class InvalidHeader extends Data.TaggedError("Framing.InvalidHeader") {}

const frames = Stream.mapAccum(
  () => ({ parts: new Array<Uint8Array>(), remaining: 0 }),
  (pending, bytes: Uint8Array) => {
    const messages: Effect.Effect<
      Message,
      Schema.SchemaError | InvalidHeader
    >[] = [];
    // A large response can span many reads. Join its bytes only once.
    pending.parts.push(bytes);
    pending.remaining -= bytes.length;
    if (pending.remaining > 0) return [pending, messages] as const;
    let buffer = Buffer.concat(pending.parts);
    pending.parts.length = 0;
    pending.remaining = 0;
    while (buffer.length > 0) {
      const header = buffer.indexOf("\r\n\r\n");
      if (header === -1) break;
      const match = /^Content-Length:[ \t]*(\d+)[ \t]*$/im.exec(
        buffer.toString("ascii", 0, header),
      );
      if (!match || !Number.isSafeInteger(Number(match[1]))) {
        messages.push(Effect.fail(new InvalidHeader()));
        break;
      }
      const start = header + 4;
      const end = start + Number(match[1]);
      if (end > buffer.length) {
        pending.remaining = end - buffer.length;
        break;
      }
      messages.push(parse(buffer.toString("utf8", start, end)));
      buffer = buffer.subarray(end);
    }
    if (buffer.length) pending.parts.push(buffer);
    return [pending, messages] as const;
  },
);

/** Delivers each complete message before decoding the next frame in the same read. */
export const decode = <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
  stream.pipe(frames, Stream.flattenEffect);
