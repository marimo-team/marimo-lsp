import * as NodePath from "node:path";

import { expect } from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Deferred, Effect, Fiber, FileSystem, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as Kernel from "../../../src/host/notebook/Kernel.ts";
import * as EffectTest from "../../lib/EffectTest.ts";
import { layer, pythonExecutable } from "../../lib/hostLayer.ts";

const it = EffectTest.make(layer);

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
    const opening = yield* Kernel.make({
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
  "waits for the initial snapshot and a confirmed edit before running cells",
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
      const { pathname } = new URL(
        input instanceof Request ? input.url : input,
      );
      if (pathname.endsWith("/runtime/runs")) submitted = true;
      const response = await fetch(input, init);
      if (
        !pathname.includes("/notebooks/") ||
        !pathname.endsWith("/events") ||
        !response.body
      )
        return response;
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
    const opening = yield* Kernel.make({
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
    const running = yield* kernel
      .run([{ id, code: "1" }], [id])
      .pipe(Effect.forkScoped);
    yield* Deferred.await(sawDocument);
    expect(submitted).toBe(false);
    yield* Deferred.succeed(releaseDocument, undefined);
    const run = yield* Fiber.join(running);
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
  }, Effect.scoped),
  30_000,
);
