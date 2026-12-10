/**
 * Opens a scoped HTTP client to marimo in the notebook's Python environment.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { statSync, watchFile, unwatchFile } from "node:fs";
import * as NodePath from "node:path";

import * as Host from "@marimo-team/host-protocol/Host";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Data,
  Effect,
  Exit,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ExtensionContext from "../platform/ExtensionContext.ts";

/** A failure to launch the child or establish the host connection. */
export class StartError extends Data.TaggedError("Launcher.StartError")<{
  readonly message: string;
}> {}

export interface Target {
  readonly pythonExecutable: string;
  readonly controllerId?: string;
}

/** Attaching joins a running host. Starting may create or replace it. */
export type Mode = "attach" | "start";

export interface Options {
  /** The extension-issued protocol ID shared by all editors of this notebook. */
  readonly notebookId: typeof Schemas.NotebookId.Type;
  /** Absolute local path passed to the notebook's Python process. */
  readonly notebookPath: string;
  readonly target: Target;
  readonly mode: Mode;
}

const directoryFor = Effect.fnUntraced(function* (
  notebookId: typeof Schemas.NotebookId.Type,
) {
  const { globalStorageUri } = yield* ExtensionContext.Service;
  const key = createHash("sha256").update(notebookId).digest("hex");
  return NodePath.join(globalStorageUri.fsPath, "hosts-v1", key);
});

/** Signals when an editor opens a shared host, including one already running. */
export const availability = (notebookId: typeof Schemas.NotebookId.Type) =>
  Stream.unwrap(
    Effect.map(directoryFor(notebookId), (directory) => {
      const file = NodePath.join(directory, "active.json");
      return Stream.callback<void>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const changed = (stats: { size: number }) => {
              if (stats.size > 0) Queue.offerUnsafe(queue, undefined);
            };
            watchFile(file, { interval: 250, persistent: false }, changed);
            const existing = statSync(file, { throwIfNoEntry: false });
            if (existing) changed(existing);
            return changed;
          }),
          (changed) => Effect.sync(() => unwatchFile(file, changed)),
        ),
      );
    }),
  );

const decodeListener = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      port: Schema.Int,
      token: Schema.String,
      marimo_version: Schema.String,
    }),
  ),
);

const open = Effect.fnUntraced(function* ({
  target: { pythonExecutable, controllerId },
  notebookPath,
  notebookId,
  mode,
}: Options) {
  const { extensionUri } = yield* ExtensionContext.Service;
  const hostDir = NodePath.join(extensionUri.fsPath, "resources", "host");
  const directory = yield* directoryFor(notebookId);
  const target = JSON.stringify([pythonExecutable, controllerId ?? null]);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        pythonExecutable,
        [hostDir, notebookPath, directory, target, mode],
        {
          cwd: NodePath.dirname(notebookPath),
          env: { PYTHONDONTWRITEBYTECODE: "1" },
          extendEnv: true,
          stdin: "pipe",
          stderr: "inherit",
          forceKillAfter: "5 seconds",
        },
      ),
    )
    .pipe(
      Effect.mapError((cause) => new StartError({ message: cause.message })),
    );

  // Closing stdin releases this editor’s lease on the shared host.
  yield* Effect.addFinalizer(() =>
    Stream.empty.pipe(
      Stream.run(child.stdin),
      Effect.andThen(child.exitCode),
      Effect.timeout("5 seconds"),
      Effect.ignore,
    ),
  );

  const listener = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(decodeListener),
    Effect.mapError(
      () =>
        new StartError({
          message: "The child did not report its HTTP listener",
        }),
    ),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new StartError({ message: "The child was not ready in time" }),
        ),
    }),
  );
  yield* Effect.annotateCurrentSpan("marimo.version", listener.marimo_version);
  const httpClient = yield* HttpClient.HttpClient;
  const fetch = yield* FetchHttpClient.Fetch;
  const lifetime = new AbortController();
  // A stopped host's port can be reused. Cancel its streams and prevent later requests
  // from sending its token to the next process to bind that port.
  yield* child.exitCode.pipe(
    Effect.ensuring(Effect.sync(() => lifetime.abort())),
    Effect.ignore,
    Effect.forkScoped,
  );

  const client = yield* HttpApiClient.makeWith(Host.Api, {
    baseUrl: `http://127.0.0.1:${listener.port}/api/marimo/v1`,
    httpClient: httpClient.pipe(
      HttpClient.mapRequest(HttpClientRequest.bearerToken(listener.token)),
      HttpClient.transformResponse(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
          fetch(input, {
            ...init,
            redirect: "error",
            signal: init?.signal
              ? AbortSignal.any([init.signal, lifetime.signal])
              : lifetime.signal,
          }),
        ),
      ),
    ),
  });
  // Each Python host serves one notebook under its own protocol ID.
  const hostNotebookId = yield* client.Host.events({
    query: { kinds: "notebook" },
    headers: {},
  }).pipe(
    Stream.unwrap,
    Stream.takeWhile((event) => event.event !== "ready"),
    Stream.filter((event) => event.event === "notebook"),
    Stream.map((event) => event.data.notebook.id),
    Stream.runHead,
    Effect.mapError(
      (cause) =>
        new StartError({
          message:
            "detail" in cause && typeof cause.detail === "string"
              ? cause.detail
              : cause instanceof Error
                ? cause.message
                : "Could not read the notebook host catalog.",
        }),
    ),
  );
  if (Option.isNone(hostNotebookId))
    return yield* Effect.fail(
      new StartError({ message: "The host did not open the notebook." }),
    );
  return {
    client: client.Notebook,
    params: { notebookId: hostNotebookId.value },
    closed: lifetime.signal,
  };
});

/**
 * Attaches to the notebook host, starting it in the requested environment when needed.
 *
 * Supply `FetchHttpClient.layer` and keep the scope open while using the client.
 * Closing the scope releases this client. The last client releases the host.
 *
 * Startup failures, including the 30-second readiness timeout, fail the effect
 * with {@link StartError} and release the child.
 */
export const connect = Effect.fn("Launcher.connect")(function* (
  options: Options,
) {
  const childScope = yield* Scope.fork(yield* Effect.scope);
  return yield* open(options).pipe(
    Scope.provide(childScope),
    Effect.onError((cause) => Scope.close(childScope, Exit.failCause(cause))),
  );
});
