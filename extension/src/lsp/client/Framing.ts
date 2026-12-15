/**
 * Frames LSP messages on a byte stream using Content-Length.
 * @module
 */
import { Buffer } from "node:buffer";

import { Effect, Stream } from "effect";
import type * as Lsp from "vscode-languageserver-protocol";

/** Encodes a JSON-RPC message with its UTF-8 byte length. */
export function encode(message: object) {
  const json = JSON.stringify({ jsonrpc: "2.0", ...message });
  return Buffer.from(
    `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`,
  );
}

/** Decodes complete messages and holds partial headers and bodies for the next read. */
export const decode = Stream.mapAccumEffect(
  (): Buffer => Buffer.alloc(0),
  (pending, bytes: Uint8Array) =>
    Effect.try(() => {
      let buffer = Buffer.concat([pending, bytes]);
      const messages: Lsp.Message[] = [];
      while (true) {
        const header = buffer.indexOf("\r\n\r\n");
        if (header === -1) break;
        const match = /^Content-Length:[ \t]*(\d+)[ \t]*$/im.exec(
          buffer.toString("ascii", 0, header),
        );
        if (!match) throw new Error("Missing LSP Content-Length");
        const start = header + 4;
        const end = start + Number(match[1]);
        if (end > buffer.length) break;
        messages.push(JSON.parse(buffer.toString("utf8", start, end)));
        buffer = buffer.subarray(end);
      }
      return [buffer, messages] as const;
    }),
);
