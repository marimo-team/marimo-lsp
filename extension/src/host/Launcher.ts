/**
 * Opens a scoped HTTP client to marimo in the notebook's Python environment.
 *
 * @module
 */
import * as NodePath from "node:path";

import * as Host from "@marimo-team/host-protocol/Host";
import { Data, Effect, Exit, Option, Schema, Scope, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ExtensionContext from "../platform/ExtensionContext.ts";

/** A failure to launch the child or establish the host connection. */
export class StartError extends Data.TaggedError("Launcher.StartError")<{
  readonly message: string;
}> {}

interface StartOptions {
  /** Python executable used to import marimo and run the notebook. */
  readonly pythonExecutable: string;
  /** The child runs in the parent directory of this absolute notebook path. */
  readonly notebookPath: string;
}

const decodeListener = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      port: Schema.Int,
      token: Schema.String,
      marimo_version: Schema.String,
    }),
  ),
);

const startChild = Effect.fnUntraced(function* ({
  pythonExecutable,
  notebookPath,
}: StartOptions) {
  const { extensionUri } = yield* ExtensionContext.Service;
  const hostDir = NodePath.join(extensionUri.fsPath, "resources", "host");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(pythonExecutable, [hostDir, notebookPath], {
        cwd: NodePath.dirname(notebookPath),
        env: { PYTHONDONTWRITEBYTECODE: "1" },
        extendEnv: true,
        stdin: "pipe",
        stderr: "inherit",
        forceKillAfter: "5 seconds",
      }),
    )
    .pipe(
      Effect.mapError((cause) => new StartError({ message: cause.message })),
    );

  // Closing stdin lets marimo release its sessions before the spawner reaps the child.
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

/** Starts a private Python child and releases it when its notebook scope closes. */
export const start = Effect.fn("Launcher.start")(function* (
  options: StartOptions,
) {
  const childScope = yield* Scope.fork(yield* Effect.scope);
  return yield* startChild(options).pipe(
    Scope.provide(childScope),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new StartError({ message: "The child was not ready in time" }),
        ),
    }),
    Effect.onError((cause) => Scope.close(childScope, Exit.failCause(cause))),
  );
});
