/**
 * Opens authenticated event streams on a local marimo host.
 * @module
 */
import * as Protocol from "@marimo-team/host-protocol/Host";
import * as NotebookProtocol from "@marimo-team/host-protocol/Notebook";
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Data, Effect, Schema, Stream } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { HttpApi, HttpApiClient } from "effect/http-api";

/** A failure to follow the host catalog or a notebook. */
export class ConnectionError extends Data.TaggedError("Host.ConnectionError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const idleTimeout = "45 seconds";

// Only unfamiliar names can use the fallback. A malformed known event must
// still fail validation against its protocol schema.
const knownEvents = new Set<string>(
  [
    ...Protocol.StreamEvent.members,
    ...NotebookProtocol.StreamEvent.members,
  ].map((schema) => schema.fields.event.literal),
);

export const UnknownEvent = Schema.Struct({
  _tag: Schema.tagDefaultOmit("UnknownEvent"),
  event: Schema.String.check(
    Schema.makeFilter((name) => !knownEvents.has(name)),
  ),
  id: Schema.optionalKey(Schema.String),
  data: Schema.Unknown,
});

const CatalogEvent = Schema.Union([Protocol.StreamEvent, UnknownEvent]);
const NotebookEvent = Schema.Union([
  NotebookProtocol.StreamEvent,
  UnknownEvent,
]);

const Api = HttpApi.make("Host")
  .add(Protocol.group(CatalogEvent), NotebookProtocol.group(NotebookEvent))
  .middleware(Protocol.RequestValidation)
  .middleware(Protocol.HostToken);

export const make = Effect.fnUntraced(function* (
  record: typeof S.HostRecord.Type,
) {
  // The record schema accepts any string. Keep the bearer token on this machine.
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\//.test(record.url)) {
    return yield* new ConnectionError({
      message: "Expected a loopback host URL.",
    });
  }

  const httpClient = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.bearerToken(record.token)),
    HttpClient.timeout(idleTimeout),
    HttpClient.withScope,
    HttpClient.transformResponse((request) =>
      request.pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
        }),
        Effect.flatMap(checkResponse),
      ),
    ),
  );

  return yield* HttpApiClient.makeWith(Api, {
    baseUrl: record.url,
    httpClient,
    // Reading a problem response can stall after the headers arrive.
    transformResponse: Effect.timeout(idleTimeout),
  });
});

function checkResponse(response: HttpClientResponse.HttpClientResponse) {
  // Let the protocol client decode problem responses.
  if (response.status !== 200) return Effect.succeed(response);

  const contentType = response.headers["content-type"]
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "text/event-stream") {
    return Effect.fail(
      new ConnectionError({ message: "Expected a host event stream." }),
    );
  }

  // Apply the idle timeout before the SSE decoder drops heartbeat comments.
  const timed: HttpClientResponse.HttpClientResponse = Object.create(response, {
    stream: { get: () => Stream.timeout(response.stream, idleTimeout) },
  });
  return Effect.succeed(timed);
}
