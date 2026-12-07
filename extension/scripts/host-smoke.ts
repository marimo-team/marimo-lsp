/**
 * Runs the window's host outside VS Code and checks it end to end.
 *
 * It loads the Pyodide bundle, serves the host on loopback with its record,
 * opens a notebook, starts a kernel in the given Python (by default the
 * project's), runs a cell, and
 * follows the run on the notebook stream through the HTTP client. It also
 * checks the catalog stream, the record, and the token.
 *
 * Bundled to `dist/` by `pnpm test:host`, because the host finds the Pyodide
 * bundle beside `dist/`.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Fiber, Layer, Logger, Redacted, Stream } from "effect";

import * as Bridge from "../src/host/Bridge.ts";
import * as Client from "../src/host/Client.ts";
import * as Server from "../src/host/Server.ts";

// The kernel's Python: the first argument, or the project's environment.
const python =
  process.argv[2] ??
  NodeChildProcess.execFileSync(
    "uv",
    ["run", "python", "-c", "import sys; print(sys.executable)"],
    { cwd: NodePath.resolve(__dirname, "..", ".."), encoding: "utf8" },
  ).trim();

const state = NodeFs.mkdtempSync(
  NodePath.join(NodeOs.tmpdir(), "marimo-host-"),
);
process.env.XDG_STATE_HOME = state;

const key = () => ({ idempotencyKey: crypto.randomUUID() });

const program = Effect.gen(function* () {
  const bridge = yield* Bridge.Service;
  const server = yield* Server.Service;
  const client = yield* Client.Service;
  const token = Redacted.value(server.token);

  const records =
    process.platform === "win32"
      ? []
      : NodeFs.readdirSync(NodePath.join(state, "marimo", "hosts-v1"));
  if (process.platform !== "win32") {
    NodeAssert.equal(records.length, 1, "one host record");
    const record = JSON.parse(
      NodeFs.readFileSync(
        NodePath.join(state, "marimo", "hosts-v1", records[0]),
        "utf8",
      ),
    );
    NodeAssert.equal(record.url, server.url);
    NodeAssert.equal(record.token, token);
    NodeAssert.equal(record.process.pid, process.pid);
  }

  const unauthorized = yield* Effect.promise(() =>
    fetch(`${server.url}/events`),
  );
  NodeAssert.equal(unauthorized.status, 401, "requests need the token");

  const notebookId = yield* bridge.open({
    path: null,
    name: "smoke.py",
    contents: {
      cells: [
        {
          id: "Hbol",
          code: "x = 41 + 1\nprint('hi')\nx",
          name: "_",
          config: {},
        },
      ],
      app_config: {},
    },
  });
  yield* bridge.setEnvironment(notebookId, {
    executable: python,
    working_directory: state,
  });
  const params = { notebookId };

  const catalog = yield* Effect.promise(async () => {
    const response = await fetch(`${server.url}/events`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.body) throw new Error("the catalog stream has no body");
    const reader = response.body.getReader();
    let text = "";
    while (!text.includes("event: ready")) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- reads a stream
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader.cancel();
    return text;
  });
  NodeAssert.match(catalog, /event: host/);
  NodeAssert.match(catalog, new RegExp(`"id":"${notebookId}"`));

  const events = yield* client.Notebook.events({
    params,
    query: {},
    headers: { attachmentKind: "smoke" },
  });
  const seen = yield* events.pipe(
    Stream.takeUntil(
      (event) =>
        event.event === "execution" &&
        event.data.execution.state.status === "completed",
    ),
    Stream.runCollect,
    Effect.timeout("60 seconds"),
    Effect.forkChild,
  );

  // The host's problems reach the client as the endpoint's errors.
  const refused = yield* Effect.flip(
    client.Notebook.restart({ params, headers: key() }),
  );
  NodeAssert.equal(refused._tag, "NoRuntimeProblem");

  const started = yield* client.Notebook.start({
    params,
    headers: key(),
    payload: {},
  });
  NodeAssert.equal(started.status, 202);
  yield* Client.ready(params.notebookId, started.body);
  console.log(`host: ${server.url}`);
  console.log(
    `follow: curl -N -H 'Authorization: Bearer ${token}' ${server.url}/notebooks/${notebookId}/events`,
  );
  const run = yield* client.Notebook.run({
    params,
    headers: key(),
    payload: { cells: [{ id: Schemas.CellId.make("Hbol") }] },
  });
  NodeAssert.ok(["queued", "running"].includes(run.state.status));

  const collected = Array.from(yield* Fiber.join(seen));
  const kinds = collected.map((event) => event.event);
  console.log(`events: ${kinds.join(" ")}`);
  const output = collected.find((event) => event.event === "output");
  NodeAssert.ok(output !== undefined, "an output");
  NodeAssert.match(JSON.stringify(output), /42/);
  const printed = collected.find((event) => event.event === "console");
  NodeAssert.match(JSON.stringify(printed), /hi\\n/);
  const completed = collected.at(-1);
  NodeAssert.ok(completed?.event === "execution");
  NodeAssert.equal(completed.data.execution.state.status, "completed");

  yield* client.Notebook.stop({ params, headers: key() });
  yield* bridge.close(notebookId);
});

const layer = Client.layer.pipe(
  Layer.provideMerge(Server.layer),
  Layer.provideMerge(Bridge.layer),
  Layer.provide(Logger.layer([Logger.consolePretty()])),
);

// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the script's entry point
Effect.runPromise(Effect.scoped(Effect.provide(program, layer))).then(
  () => {
    const left =
      process.platform === "win32"
        ? []
        : NodeFs.readdirSync(NodePath.join(state, "marimo", "hosts-v1"));
    NodeAssert.equal(left.length, 0, "the record is removed on close");
    NodeFs.rmSync(state, { recursive: true, force: true });
    console.log("host smoke test passed");
    process.exit(0);
  },
  (error: unknown) => {
    console.error(error, JSON.stringify(error, null, 2));
    process.exit(1);
  },
);
