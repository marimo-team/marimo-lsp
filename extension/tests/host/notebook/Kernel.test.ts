import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Deferred, Effect, Fiber, FileSystem, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as Kernel from "../../../src/host/notebook/Kernel.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import { dependencies, pythonExecutable } from "../../lib/hostLayer.ts";

const it = EffectTest.make(dependencies);

const open = (options: Kernel.Options) =>
  Kernel.Service.use((kernels) => kernels.open(options)).pipe(
    Effect.provide(Kernel.layer),
  );

it.live(
  "fails a pending snapshot wait when the host exits with the event stream still open",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const notebookPath = NodePath.join(directory, "pending.py");
    yield* fs.writeFileString(
      notebookPath,
      "import marimo\napp = marimo.App()\n",
    );

    const child =
      yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
    const subscribed = Promise.withResolvers<void>();
    const opening = yield* open({
      notebookPath,
      pythonExecutable,
      notebookId: Schemas.NotebookId.make("pending"),
    }).pipe(
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
        ChildProcessSpawner.make((command) =>
          spawner
            .spawn(command)
            .pipe(Effect.tap((handle) => Deferred.succeed(child, handle))),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, async () => {
        subscribed.resolve();
        return new Response(new ReadableStream(), {
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
      Effect.flip,
      Effect.forkScoped,
    );

    yield* Effect.promise(() => subscribed.promise);
    yield* Stream.run(Stream.empty, (yield* Deferred.await(child)).stdin);

    expect((yield* Fiber.join(opening)).message).toBe(
      "The notebook host stopped.",
    );
  }, Effect.scoped),
  15_000,
);

it.live(
  "waits for a confirmed edit and rechecks the selection before submitting cells",
  // Release the kernel before the host fixture removes its Python log directory.
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const notebookPath = NodePath.join(directory, "revision.py");
    yield* fs.writeFileString(
      notebookPath,
      "import marimo\napp = marimo.App()\n",
    );

    const sawReady = yield* Deferred.make<void>();
    const releaseReady = yield* Deferred.make<void>();
    const sawDocument = yield* Deferred.make<void>();
    const releaseDocument = yield* Deferred.make<void>();

    let live = false;
    let submitted = false;
    const observe: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);

      if (url.pathname.endsWith("/runtime/runs")) {
        submitted = true;
      }

      const response = await fetch(input, init);
      if (
        !url.pathname.includes("/notebooks/") ||
        !url.pathname.endsWith("/events") ||
        !response.body
      ) {
        return response;
      }

      const body = response.body;
      const frames = Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => cause,
      }).pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapEffect(
          Effect.fnUntraced(function* (line) {
            if (line === "event: ready") {
              yield* Deferred.succeed(sawReady, undefined);
              yield* Deferred.await(releaseReady);
              live = true;
            } else if (live && line === "event: document") {
              yield* Deferred.succeed(sawDocument, undefined);
              yield* Deferred.await(releaseDocument);
            }
            return line + "\n";
          }),
        ),
        Stream.encodeText,
        Stream.toReadableStream,
      );
      return new Response(frames, {
        headers: response.headers,
        status: response.status,
      });
    };

    const notebookId = Schemas.NotebookId.make("file:///notebooks/revision.py");
    const opening = yield* open({
      notebookPath,
      pythonExecutable,
      notebookId,
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, observe),
      Effect.forkScoped,
    );

    yield* Deferred.await(sawReady);
    expect(opening.pollUnsafe()).toBeUndefined();

    yield* Deferred.succeed(releaseReady, undefined);
    const kernel = yield* Fiber.join(opening);

    const id = Schemas.CellId.make("A");
    const runtime = yield* kernel.start;
    const cells = [{ id, code: "1" }];
    const request = { targets: [id] };
    let selected = true;
    const pending = yield* runtime
      .submit(cells, request, () => selected)
      .pipe(Effect.flip, Effect.forkScoped);

    yield* Deferred.await(sawDocument);
    expect(submitted).toBe(false);

    selected = false;
    yield* Deferred.succeed(releaseDocument, undefined);
    expect((yield* Fiber.join(pending)).message).toContain("changed");
    expect(submitted).toBe(false);

    const run = yield* runtime.submit(cells, request);
    expect(run.notebook_id).toBe(notebookId);

    const events = yield* kernel.events.pipe(
      Stream.flattenIterable,
      Stream.takeUntil(
        (event) => event._tag === "Run" && event.run.id === run.id,
      ),
      Stream.runCollect,
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        _tag: "Runtime",
        runtime: expect.objectContaining({
          notebook_id: notebookId,
          id: run.runtime_id,
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        _tag: "Run",
        run: expect.objectContaining({ notebook_id: notebookId, id: run.id }),
      }),
    );
    expect(submitted).toBe(true);

    yield* kernel.restart;
    yield* runtime.ended;
    const expired = yield* Effect.flip(runtime.submit(cells, request));
    expect(expired.message).toContain("no longer current");
  }, Effect.scoped),
  30_000,
);

it.live(
  "delivers a large widget message and the next function result after a kernel restart",
  Effect.fn(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const notebookPath = NodePath.join(dir, "widget.py");
    yield* fs.writeFileString(
      notebookPath,
      "import marimo\napp = marimo.App()\n",
    );

    const kernel = yield* open({
      notebookPath,
      pythonExecutable,
      notebookId: Schemas.NotebookId.make("widget"),
    });

    const id = Schemas.CellId.make("cell");
    const code = [
      "import marimo as mo",
      "table = mo.ui.table([1, 2])",
      "from marimo._plugins.ui._impl.comm import MarimoComm",
      "from marimo._plugins.ui._impl.anywidget.init import WIDGET_COMM_MANAGER",
      "comm = MarimoComm('test-model', WIDGET_COMM_MANAGER, 'jupyter.widget', {'method': 'open', 'state': {}})",
      // A widget can reply to a small request with enough data to exceed
      // the SSE decoder's default 10 MiB limit after base64 encoding.
      "comm.on_msg(lambda msg: comm.send(msg['content']['data'], buffers=[*msg['buffers'], bytes(8 * 1024 * 1024)]))",
    ].join("\n");

    yield* kernel.restart;

    const opened = yield* Deferred.make<void>();
    const echoed = yield* Deferred.make<unknown>();
    const result = yield* Deferred.make<unknown>();

    yield* kernel.events.pipe(
      Stream.flattenIterable,
      Stream.filter(Kernel.Event.$is("Widget")),
      Stream.map((e) => e.widget),
      Stream.runForEach((msg) => {
        if (msg._tag === "FunctionResult") {
          return Deferred.succeed(result, msg);
        }
        if (msg._tag === "ModelOpened" && msg.modelId === "test-model") {
          return Deferred.succeed(opened, undefined);
        }
        if (msg._tag === "ModelMessage" && msg.modelId === "test-model") {
          return Deferred.succeed(echoed, msg);
        }
        return Effect.void;
      }),
      Effect.forkScoped,
    );

    const runtime = yield* kernel.start;
    yield* runtime.submit([{ id, code }], { targets: [id] });
    yield* Deferred.await(opened);

    yield* kernel.widgetClient.sendModelValue({
      modelId: "test-model",
      message: { method: "custom", content: "hello" },
      buffers: ["AQI="],
    });
    expect(yield* Deferred.await(echoed)).toMatchObject({
      _tag: "ModelMessage",
      content: "hello",
      buffers: ["AQI=", expect.any(String)],
    });

    yield* kernel.widgetClient.invokeFunction({
      functionCallId: "test-call",
      namespace: "cell-0",
      functionName: "get_row_ids",
      args: {},
    });
    expect(yield* Deferred.await(result)).toMatchObject({
      functionCallId: "test-call",
      found: true,
      status: { code: "ok" },
      value: { all_rows: true },
    });
  }, Effect.scoped),
  30_000,
);
