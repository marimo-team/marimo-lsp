import * as Net from "node:net";

import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue } from "effect";

import * as Dap from "../../../src/binding/debug/Dap.ts";

const uri = "vscode-notebook-cell:/café.py#cell1";
const path = "/tmp/日本語/__marimo__cell_1_.py";
const request = (seq: number, command: string) => ({
  type: "request",
  seq,
  command,
});

function response(request_seq: number, command: string, success = true) {
  return {
    type: "response",
    seq: request_seq + 10,
    request_seq,
    command,
    success,
  };
}

function frame(message: unknown) {
  const body = JSON.stringify(message);
  return Buffer.from(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

it("splits concatenated frames at every byte, including inside Unicode", () => {
  const bodies = [JSON.stringify({ path }), JSON.stringify({ uri })];
  const bytes = Buffer.concat([frame({ path }), frame({ uri })]);
  for (let i = 0; i < bytes.length; i++) {
    const output: string[] = [];
    const feed = Dap.makeFrameReader((body) => output.push(body));
    feed(bytes.subarray(0, i));
    feed(bytes.subarray(i));
    expect(output).toEqual(bodies);
  }
});

const connect = Effect.fnUntraced(function* () {
  const address = yield* Deferred.make<number>();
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
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (addr && typeof addr !== "string") {
      Deferred.doneUnsafe(address, Effect.succeed(addr.port));
    }
  });

  const proxy = yield* Dap.make(
    yield* Deferred.await(address),
    new Map([[uri, path]]),
    (m) => Queue.offerUnsafe(messages, m),
  );

  proxy.handleMessage(request(1, "attach"));
  const socket = yield* Deferred.await(connection);
  expect(yield* Queue.take(requests)).toEqual(request(1, "attach"));
  return { proxy, socket, requests, messages };
});

it.live(
  "maps breakpoint and frame sources and gates readiness on matching success responses",
  () =>
    Effect.gen(function* () {
      const { proxy, socket, requests, messages } = yield* connect();
      const ready = yield* proxy.ready.pipe(Effect.forkScoped);

      const source = { path: uri };
      proxy.handleMessage({
        ...request(2, "setBreakpoints"),
        arguments: { source },
      });
      expect(yield* Queue.take(requests)).toMatchObject({
        arguments: { source: { path } },
      });
      expect(source.path).toBe(uri);

      proxy.handleMessage(request(3, "configurationDone"));
      expect(yield* Queue.take(requests)).toEqual(
        request(3, "configurationDone"),
      );

      socket.write(frame(response(1, "attach")));
      socket.write(frame(response(5, "configurationDone")));
      yield* Queue.takeN(messages, 2);
      expect(ready.pollUnsafe()).toBeUndefined();

      socket.write(frame(response(3, "configurationDone")));
      yield* Fiber.join(ready);
      yield* Queue.take(messages);

      const frames = [
        { source: { path, sourceReference: 12 } },
        { source: { path: "other.py" } },
      ];
      socket.write(
        frame({ ...response(4, "stackTrace"), body: { stackFrames: frames } }),
      );
      expect(yield* Queue.take(messages)).toMatchObject({
        body: {
          stackFrames: [
            { source: { path: uri, sourceReference: 0 } },
            frames[1],
          ],
        },
      });

      proxy.handleMessage(request(5, "terminate"));
      expect(proxy.isActive()).toBe(false);
      expect(yield* Queue.take(requests)).toMatchObject({
        command: "disconnect",
        arguments: { terminateDebuggee: false },
      });

      socket.end(frame(response(5, "disconnect")));
      expect(yield* Queue.take(messages)).toMatchObject({
        command: "terminate",
      });
      yield* proxy.closed;
    }),
);

it.live("fails pending configuration on rejection or disconnect", () =>
  Effect.gen(function* () {
    const { proxy, socket } = yield* connect();
    proxy.handleMessage(request(2, "configurationDone"));
    socket.write(frame(response(2, "configurationDone", false)));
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
      proxy.handleMessage(request(2, "configurationDone"));
      proxy.handleMessage(request(3, "disconnect"));
      socket.write(frame(response(1, "attach")));
      socket.write(frame(response(2, "configurationDone")));
      yield* Queue.takeN(messages, 2);
      expect((yield* Effect.flip(proxy.ready)).message).toContain("cancelled");
    }),
);
