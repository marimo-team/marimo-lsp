import * as Net from "node:net";

import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue } from "effect";

import * as Dap from "../../../src/binding/debug/Dap.ts";

const request = (seq: number, command: string) => ({
  type: "request",
  seq,
  command,
});

function reply(request_seq: number, command: string, success = true) {
  return frame({
    type: "response",
    seq: request_seq + 10,
    request_seq,
    command,
    success,
  });
}

function frame(message: unknown) {
  const body = JSON.stringify(message);
  return Buffer.from(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

it("splits concatenated frames at every byte, including inside Unicode", () => {
  const messages = [{ path: "/tmp/日本語.py" }, { path: "café.py" }];
  const bytes = Buffer.concat(messages.map(frame));
  for (let i = 0; i < bytes.length; i++) {
    const output: unknown[] = [];
    const feed = Dap.makeFrameReader((body) => output.push(JSON.parse(body)));
    feed(bytes.subarray(0, i));
    feed(bytes.subarray(i));
    expect(output).toEqual(messages);
  }
});

const connect = Effect.fnUntraced(function* () {
  const connection = yield* Deferred.make<Net.Socket>();
  const requests = yield* Queue.unbounded<unknown>();
  const messages = yield* Queue.unbounded<unknown>();

  const server = Net.createServer((socket) => {
    socket.on(
      "data",
      Dap.makeFrameReader((body) =>
        Queue.offerUnsafe(requests, JSON.parse(body)),
      ),
    );
    Deferred.doneUnsafe(connection, Effect.succeed(socket));
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
  yield* Effect.callback<void>((resume) => {
    server.listen(0, "127.0.0.1", () => resume(Effect.void));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP");
  const proxy = yield* Dap.make(address.port, new Map(), (m) =>
    Queue.offerUnsafe(messages, m),
  );
  proxy.handleMessage(request(1, "attach"));
  proxy.handleMessage(request(2, "configurationDone"));
  const socket = yield* Deferred.await(connection);
  yield* Queue.takeN(requests, 2);
  return { proxy, socket, requests, messages };
});

it.live(
  "waits for matching startup replies and translates Stop into a detach",
  () =>
    Effect.gen(function* () {
      const { proxy, socket, requests, messages } = yield* connect();
      const ready = yield* proxy.ready.pipe(Effect.forkScoped);

      socket.write(reply(1, "attach"));
      socket.write(reply(5, "configurationDone"));
      yield* Queue.takeN(messages, 2);
      expect(ready.pollUnsafe()).toBeUndefined();

      socket.write(reply(2, "configurationDone"));
      yield* Fiber.join(ready);
      yield* Queue.take(messages);

      proxy.handleMessage(request(5, "terminate"));
      expect(proxy.isActive()).toBe(false);
      expect(yield* Queue.take(requests)).toMatchObject({
        command: "disconnect",
        arguments: { terminateDebuggee: false },
      });

      socket.end(reply(5, "disconnect"));
      expect(yield* Queue.take(messages)).toMatchObject({
        command: "terminate",
      });
      yield* proxy.closed;
    }),
);

it.live("fails pending configuration on rejection or disconnect", () =>
  Effect.gen(function* () {
    const { proxy, socket } = yield* connect();
    socket.write(reply(2, "configurationDone", false));
    expect((yield* Effect.flip(proxy.ready)).message).toContain(
      "configurationDone",
    );

    const second = yield* connect();
    second.socket.end();
    expect((yield* Effect.flip(second.proxy.ready)).message).toContain(
      "disconnected",
    );
  }),
);

it.live(
  "does not become ready after VS Code cancelled a pending attachment",
  () =>
    Effect.gen(function* () {
      const { proxy, socket, messages } = yield* connect();
      proxy.handleMessage(request(3, "disconnect"));
      socket.write(reply(1, "attach"));
      socket.write(reply(2, "configurationDone"));
      yield* Queue.takeN(messages, 2);
      expect((yield* Effect.flip(proxy.ready)).message).toContain("cancelled");
    }),
);
