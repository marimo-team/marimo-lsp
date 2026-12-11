/**
 * Opens a scoped HTTP client to marimo in the notebook's Python environment.
 *
 * @module
 */
import * as NodePath from "node:path";

import * as Host from "@marimo-team/host-protocol/Host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data, Effect, Exit, Schema, Scope, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { MINIMUM_MARIMO_KERNEL_VERSION } from "../constants.ts";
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

const decodeStartup = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        port: Schema.Int,
        token: Schema.String,
        notebook_id: Schemas.NotebookId,
        marimo_version: Schema.String,
      }),
      Schema.Struct({ error: Schema.Literal("missing_marimo") }),
      Schema.Struct({
        error: Schema.Literal("outdated_marimo"),
        marimo_version: Schema.String,
      }),
    ]),
  ),
);

const startChild = Effect.fnUntraced(function* ({
  pythonExecutable,
  notebookPath,
}: StartOptions) {
  const { extensionUri } = yield* ExtensionContext.Service;
  const hostDir = NodePath.join(extensionUri.fsPath, "resources", "host");
  const minimumVersion = MINIMUM_MARIMO_KERNEL_VERSION.value;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        pythonExecutable,
        [hostDir, notebookPath, minimumVersion],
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
    Effect.flatMap(decodeStartup),
    Effect.mapError(
      () =>
        new StartError({
          message: "The child did not report its HTTP listener",
        }),
    ),
  );
  if ("error" in listener) {
    const installed =
      listener.error === "missing_marimo"
        ? "marimo is not installed"
        : `marimo ${listener.marimo_version} is installed`;
    return yield* new StartError({
      message: `${installed} in the selected Python environment (${pythonExecutable}). Install marimo ${minimumVersion} or later there, or select another kernel.`,
    });
  }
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
  return {
    client: client.Notebook,
    params: { notebookId: listener.notebook_id },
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
