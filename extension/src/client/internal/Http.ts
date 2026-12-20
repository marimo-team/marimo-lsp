/**
 * Sends authenticated requests to a local marimo host.
 * @module
 */
import { Event } from "@marimo-team/host-protocol/Events";
import * as Protocol from "@marimo-team/host-protocol/Host";
import * as NotebookProtocol from "@marimo-team/host-protocol/Notebook";
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Data, Effect, Schema, type Scope, Stream } from "effect";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";

/** A failure to communicate with the host. */
export class ConnectionError extends Data.TaggedError("Host.ConnectionError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const idleTimeout = "45 seconds";

export type Client = HttpApiClient.ForApi<
  typeof Protocol.Api,
  never,
  Scope.Scope
>;

export const make = Effect.fnUntraced(function* (
  record: typeof S.HostRecord.Type,
) {
  // The record schema accepts any string. Keep the bearer token on this machine.
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\//.test(record.url)) {
    return yield* new ConnectionError({
      message: "Expected a loopback host URL.",
    });
  }

  const client = yield* HttpClient.HttpClient;
  const httpClient = client.pipe(
    HttpClient.mapRequest(HttpClientRequest.bearerToken(record.token)),
    HttpClient.timeout(idleTimeout),
    HttpClient.withScope,
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    ),
  );

  return yield* HttpApiClient.makeWith(Protocol.Api, {
    baseUrl: record.url,
    httpClient,
  });
});

const knownEvents = new Set<string>(
  Event.members.map((schema) => schema.fields.event.literal),
);

const decodeData = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

const decodeFailure = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.toCodecJson(Schema.Cause(Schema.Never, Schema.Defect())),
  ),
);

/**
 * Builds a response decoder for the catalog or notebook event stream.
 *
 * The protocol client parses every payload as JSON. Reading the raw response
 * lets us pass unfamiliar events through to `Events.follow`, which uses their
 * cursors even when the payload is plain text.
 */
function events<A>(group: "Host" | "Notebook", schema: Schema.Decoder<A>) {
  const decodeResponse = HttpApiClient.decodeResponse(Protocol.Api, {
    group,
    endpoint: "events",
  });
  const decode = Schema.decodeUnknownEffect(schema);

  const read = Effect.fnUntraced(function* (frame: Sse.Event) {
    // In response-only mode we must handle Effect's reserved failure event
    // before skipping unfamiliar marimo events.
    if (frame.event === "effect/http-api/stream/failure") {
      const cause = yield* decodeFailure(frame.data);
      return yield* Effect.failCause(cause);
    }

    if (!knownEvents.has(frame.event)) {
      return frame;
    }

    const data = yield* decodeData(frame.data);

    return yield* decode({
      event: frame.event,
      ...(frame.id === undefined ? {} : { id: frame.id }),
      data,
    });
  });

  return Effect.fnUntraced(function* (
    response: HttpClientResponse.HttpClientResponse,
  ) {
    if (response.status !== 200) {
      yield* decodeResponse(response).pipe(
        Effect.timeout(idleTimeout),
        Effect.asVoid,
      );
    }

    const contentType = response.headers["content-type"]
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    if (contentType !== "text/event-stream") {
      return yield* new ConnectionError({
        message: "Expected a host event stream.",
      });
    }

    return response.stream.pipe(
      // Count heartbeat comments as activity before the decoder drops them.
      Stream.timeout(idleTimeout),
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.mapEffect(read),
    );
  });
}

export const catalogEvents = events("Host", Protocol.StreamEvent);

export const notebookEvents = events("Notebook", NotebookProtocol.StreamEvent);
