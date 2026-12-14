/**
 * Opens a scoped HTTP client to marimo in the notebook's Python environment.
 *
 * @module
 */
import * as NodePath from "node:path";

import {
  defineFeature,
  makeHostContract,
} from "@marimo-team/host-protocol/experimental";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data, Effect, Exit, Schema, Scope, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { MINIMUM_MARIMO_KERNEL_VERSION } from "../constants.ts";
import * as ExtensionContext from "../platform/ExtensionContext.ts";
import type * as Environments from "../python/Environments.ts";
import * as WidgetHost from "../widgets/Host.ts";

// The notebook stream also carries marimo's own notifications, such as widget updates.
const contract = makeHostContract([
  defineFeature({
    objects: [
      // marimo 0.26.0 sends output.removed before execution.removed. Accept
      // the event so the stream advances. Removing the execution clears its output.
      {
        kind: "output.removed",
        streams: ["notebook"],
        removable: false,
        schema: Schema.optionalKey(Schema.Never),
      },
      {
        kind: "marimo",
        streams: ["notebook"],
        removable: false,
        schema: Schema.Unknown,
      },
    ],
  }),
]);
/** One record from the host's notebook stream, including marimo notifications. */
export type StreamEvent = typeof contract.events.NotebookStreamEvent.Type;

/** A failure to launch the child or establish the host connection. */
export class StartError extends Data.TaggedError("Launcher.StartError")<{
  readonly message: string;
}> {}

interface StartOptions {
  /** Python command used to import marimo and run the notebook. */
  readonly python: Environments.Command;
  /** The child runs in the parent directory of this absolute notebook path. */
  readonly notebookPath: string;
}

const decodeStartup = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.TaggedUnion({
      Success: {
        port: Schema.Int,
        token: Schema.String,
        notebook_id: Schemas.NotebookId,
        version: Schema.String,
      },
      Missing: {},
      Outdated: { version: Schema.String },
    }),
  ),
);

const startChild = Effect.fnUntraced(function* ({
  python,
  notebookPath,
}: StartOptions) {
  const { extensionUri } = yield* ExtensionContext.Service;
  const hostDir = NodePath.join(extensionUri.fsPath, "resources", "host");
  const minimumVersion = MINIMUM_MARIMO_KERNEL_VERSION.value;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        python.executable,
        [...python.args, hostDir, notebookPath, minimumVersion],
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
      Effect.andThen(child.exitStatus),
      Effect.timeout("5 seconds"),
      Effect.ignore,
    ),
  );

  const startup = yield* child.stdout.pipe(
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
  if (startup._tag !== "Success") {
    const installed =
      startup._tag === "Missing"
        ? "marimo is not installed"
        : `marimo ${startup.version} is installed`;
    return yield* new StartError({
      message: `${installed} in the selected Python environment (${python.executable}). Install marimo ${minimumVersion} or later there, or select another kernel.`,
    });
  }
  yield* Effect.annotateCurrentSpan("marimo.version", startup.version);
  const httpClient = yield* HttpClient.HttpClient;
  const fetch = yield* FetchHttpClient.Fetch;
  const lifetime = new AbortController();
  // A stopped host's port can be reused. Cancel its streams and prevent later requests
  // from sending its token to the next process to bind that port.
  yield* child.exitStatus.pipe(
    Effect.ensuring(Effect.sync(() => lifetime.abort())),
    Effect.ignore,
    Effect.forkScoped,
  );

  const baseUrl = `http://127.0.0.1:${startup.port}`;
  const authenticatedClient = httpClient.pipe(
    HttpClient.mapRequest(HttpClientRequest.bearerToken(startup.token)),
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
  );
  const client = yield* HttpApiClient.makeWith(contract.Api, {
    baseUrl: baseUrl + "/api/marimo/v1",
    httpClient: authenticatedClient,
  });
  return {
    client: client.Notebook,
    widgets: WidgetHost.make(authenticatedClient, baseUrl),
    params: { notebookId: startup.notebook_id },
    exitStatus: child.exitStatus,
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
