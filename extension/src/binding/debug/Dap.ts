/**
 * Forwards Debug Adapter Protocol (DAP) messages between VS Code and debugpy.
 *
 * @module
 */
import * as NodeNet from "node:net";

import { Data, Deferred, Effect, Schema } from "effect";

/** Reports a failed debugger connection or configuration. */
export class Error extends Data.TaggedError("Dap.Error")<{
  readonly message: string;
}> {}

const isMessage = Schema.is(
  Schema.Struct({
    type: Schema.Literals(["request", "response", "event"]),
    seq: Schema.Number,
    command: Schema.optional(Schema.String),
    request_seq: Schema.optional(Schema.Number),
    success: Schema.optional(Schema.Boolean),
    message: Schema.optional(Schema.String),
    event: Schema.optional(Schema.String),
  }),
);

const isSource = Schema.is(Schema.Struct({ path: Schema.String }));

// JSON's replacer and reviver visit nested sources (including every stack
// frame) without changing the messages VS Code shares with adapter trackers.
function translateSource(paths: ReadonlyMap<string, string>) {
  return (key: string, value: unknown): unknown => {
    if (key !== "source" || !isSource(value)) {
      return value;
    }

    const path = paths.get(value.path);
    return path ? { ...value, path, sourceReference: 0 } : value;
  };
}

/**
 * Creates a reader that delivers each complete DAP message body to `receive`.
 *
 * Pass each socket chunk to the returned function. Content-Length counts bytes,
 * so decoding must wait until the whole UTF-8 body has arrived.
 */
export function makeFrameReader(receive: (body: string) => void) {
  let pending: Buffer = Buffer.alloc(0);

  return (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const end = pending.indexOf("\r\n\r\n");
      if (end < 0) {
        return;
      }

      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(
        pending.toString("ascii", 0, end),
      );
      if (!match) {
        throw new Error({ message: "Invalid debugger message length." });
      }

      const start = end + 4;
      const next = start + Number(match[1]);
      if (pending.length < next) {
        return;
      }

      const body = pending.toString("utf8", start, next);
      pending = pending.subarray(next);
      receive(body);
    }
  };
}

/**
 * Creates a local debugpy connection that opens on the first VS Code message.
 *
 * `cellPaths` maps notebook cell URIs to the filenames used by Python. The
 * adapter translates breakpoints on the way out and stack frames on the way back.
 * Wait for `ready` before running the cell. Both `attach` and `configurationDone`
 * must succeed, and their responses can arrive in either order.
 */
export const make = Effect.fn("Dap.make")(function* (
  port: number,
  cellPaths: ReadonlyMap<string, string>,
  send: (message: object) => void,
) {
  const toFile = translateSource(cellPaths);
  const toCell = translateSource(
    new Map(Array.from(cellPaths, ([uri, path]) => [path, uri])),
  );

  const ready = yield* Deferred.make<void, Error>();
  const closed = yield* Deferred.make<void>();
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeNet.Socket()),
    (socket) => Effect.sync(() => socket.destroy()),
  );

  function close(message = "The Python debugger disconnected.") {
    Deferred.doneUnsafe(ready, Effect.fail(new Error({ message })));
    Deferred.doneUnsafe(closed, Effect.void);
  }

  const startupRequests = new Map<string, number>();
  const waitingFor = new Set(["attach", "configurationDone"]);
  let disconnecting = false;
  let terminateSeq: number | undefined;

  const read = makeFrameReader((body) => {
    const incoming: unknown = JSON.parse(body, toCell);
    if (!isMessage(incoming)) {
      throw new Error({ message: "Invalid debugger message." });
    }

    const { command, request_seq: requestSeq } = incoming;
    if (
      incoming.type === "response" &&
      command &&
      requestSeq !== undefined &&
      startupRequests.get(command) === requestSeq
    ) {
      if (!incoming.success) {
        close(incoming.message || `Python debugger rejected ${command}.`);
      } else {
        waitingFor.delete(command);
        if (waitingFor.size === 0) {
          Deferred.doneUnsafe(ready, Effect.void);
        }
      }
    }

    if (
      incoming.type === "response" &&
      command === "disconnect" &&
      requestSeq === terminateSeq &&
      terminateSeq !== undefined
    ) {
      send({ ...incoming, command: "terminate" });
    } else {
      send(incoming);
    }

    if (incoming.type === "event" && incoming.event === "terminated") {
      close();
    }
  });

  socket.on("data", (chunk) => {
    try {
      read(chunk);
    } catch {
      close("Invalid response from the Python debugger.");
      socket.destroy();
    }
  });
  socket.on("error", (error) => close(error.message));
  socket.on("close", () => close());

  let started = false;
  function handleMessage(message: unknown) {
    if (!isMessage(message) || socket.destroyed) {
      return;
    }

    if (!started) {
      started = true;
      socket.connect(port, "127.0.0.1");
    }

    let outgoing: object = message;
    if (message.type === "request") {
      const { command, seq } = message;
      if (command && (command === "initialize" || waitingFor.has(command))) {
        startupRequests.set(command, seq);
      }

      // The notebook owns the Python process. Translate Stop to a detach and
      // restore the original command on the response VS Code receives.
      if (command === "terminate" || command === "disconnect") {
        disconnecting = true;
        Deferred.doneUnsafe(
          ready,
          Effect.fail(
            new Error({ message: "Debugger attachment was cancelled." }),
          ),
        );

        if (command === "terminate") {
          terminateSeq = seq;
        }
        outgoing = {
          ...message,
          command: "disconnect",
          arguments: { terminateDebuggee: false },
        };
      }
    }

    const body = JSON.stringify(outgoing, toFile);
    socket.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  return {
    handleMessage,
    close,
    ready: Deferred.await(ready),
    closed: Deferred.await(closed),
    isActive: () => !disconnecting && !Deferred.isDoneUnsafe(closed),
  };
});
