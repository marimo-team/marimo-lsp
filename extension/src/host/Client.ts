/**
 * The extension as a client of its own host.
 *
 * It goes through the host's URL and token like any other client, so what
 * VS Code shows is what `curl` or marimo.nvim would see.
 */
import * as Host from "@marimo-team/host-protocol/Host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import * as Server from "./Server.ts";

const make = (server: Server.Interface) =>
  HttpApiClient.make(Host.Api, {
    baseUrl: server.url,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.bearerToken(Redacted.value(server.token)),
    ),
  });

export class Service extends Context.Service<
  Service,
  Effect.Success<ReturnType<typeof make>>
>()("@marimo/HostClient") {}

/** Clients keep authenticated requests on loopback by refusing redirects. */
const fetch = FetchHttpClient.layer.pipe(
  Layer.provide(
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
  ),
);

export const layer = Layer.effect(
  Service,
  Effect.flatMap(Server.Service, make),
).pipe(Layer.provide(fetch));

type Runtime = typeof Schemas.Runtime.Type;

/** The runtime ended before it was ready, so it cannot run anything. */
export class RuntimeEnded extends Data.TaggedError("Client.RuntimeEnded")<{
  readonly message: string;
}> {}

/**
 * Follows `runtime` until it is ready, as the protocol asks of a client that
 * started one: the host answers a run with `conflict` while it is starting.
 */
export const ready = Effect.fn("Client.ready")(function* (
  notebookId: typeof Schemas.NotebookId.Type,
  runtime: Runtime,
) {
  if (runtime.state.status === "ready") return runtime;
  const client = yield* Service;
  const events = yield* client.Notebook.events({
    params: { notebookId },
    query: { kinds: "runtime" },
    headers: { attachmentKind: "vscode" },
  });
  const settled = yield* events.pipe(
    Stream.filterMap((event) =>
      event.event === "runtime" &&
      event.data.runtime.id === runtime.id &&
      (event.data.runtime.state.status === "ready" ||
        event.data.runtime.state.status === "ended")
        ? Result.succeed(event.data.runtime)
        : Result.failVoid,
    ),
    Stream.runHead,
  );
  if (Option.isNone(settled)) {
    return yield* new RuntimeEnded({ message: "The host closed the stream." });
  }
  const state = settled.value.state;
  if (state.status === "ended") {
    return yield* new RuntimeEnded({
      message:
        state.outcome.kind === "failed"
          ? (state.outcome.message ?? "The kernel failed to start.")
          : "The kernel stopped before it was ready.",
    });
  }
  return settled.value;
});
