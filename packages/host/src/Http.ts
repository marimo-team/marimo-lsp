/**
 * Maps HTTP requests to the host catalog and notebook services.
 * @module
 */
import * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Effect, Layer, Schema, Sink, Stream } from "effect";
import { Digest } from "effect/crypto";
import { Sse } from "effect/encoding";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import * as Catalog from "./Catalog.ts";
import * as Notebook from "./Notebook.ts";

export const prefix = "/api/marimo/v1";
const api = Protocol.Host.Api.prefix(prefix);
const unsupportedOperation = () => Effect.fail(new Problems.UnsupportedOperationProblem());

const parseKinds = Effect.fnUntraced(function* (kinds: string | undefined) {
  if (!kinds) return undefined;
  return yield* Schema.decodeUnknownEffect(Schema.Array(Schemas.ObjectKind))(
    kinds.split(",").filter(Boolean),
  ).pipe(
    Effect.mapError(() => new Problems.InvalidRequestProblem({ detail: "Unknown object kind." })),
  );
});

const keepAlive = Stream.tick("15 seconds").pipe(
  Stream.drop(1),
  Stream.map(() => ": ping\n\n"),
);

// Open the subscription before sending 200 so missing notebooks and invalid cursors
// still return a problem response. The request scope owns the remaining stream.
const eventStream = Effect.fnUntraced(function* <
  A extends { readonly event: string; readonly id?: string; readonly data: unknown },
  E,
>(source: Stream.Stream<A, E>) {
  const [first, rest] = yield* Stream.peel(source, Sink.take<A>(1));
  const body = Stream.fromIterable(first).pipe(
    Stream.concat(rest),
    Stream.map((frame) =>
      Sse.encoder.write({
        _tag: "Event",
        event: frame.event,
        id: frame.id,
        data: JSON.stringify(frame.data),
      }),
    ),
    Stream.merge(keepAlive, { haltStrategy: "left" }),
    Stream.encodeText,
  );
  return HttpServerResponse.stream(body, {
    contentType: "text/event-stream",
    headers: { "cache-control": "no-cache" },
  });
});

const hostRoutes = HttpApiBuilder.group(api, "Host", (handlers) =>
  Effect.gen(function* () {
    const catalog = yield* Catalog.Client;
    const digest = yield* Digest.Digest;
    const notebooks = yield* Notebook.Client;
    return handlers.handleAll({
      events: ({ headers, query }) =>
        Effect.gen(function* () {
          const kinds = yield* parseKinds(query.kinds);
          return yield* eventStream(catalog.Events({ cursor: headers.cursor, kinds }));
        }),
      create: ({ payload, headers }) =>
        Effect.gen(function* () {
          if (payload.path !== undefined) return yield* unsupportedOperation();
          if (!payload.name)
            return yield* new Problems.InvalidRequestProblem({ detail: "A name is required." });
          const key = headers.idempotencyKey;
          const id = yield* Notebook.idOf(key).pipe(Effect.provideService(Digest.Digest, digest));
          return yield* notebooks.Create({
            id,
            project: payload.project_id,
            name: payload.name,
            key,
          });
        }),
    });
  }),
);

const notebookRoutes = HttpApiBuilder.group(api, "Notebook", (handlers) =>
  Effect.gen(function* () {
    const notebooks = yield* Notebook.Client;
    return handlers.handleAll({
      events: ({ params, headers, query }) =>
        Effect.gen(function* () {
          const kinds = yield* parseKinds(query.kinds);
          return yield* eventStream(
            notebooks.Events({
              id: params.notebookId,
              cursor: headers.cursor,
              kinds,
              run: query.runId,
              identity: headers.attachmentIdentity,
            }),
          );
        }),
      edit: ({ params, headers, payload }) =>
        notebooks.Edit({
          id: params.notebookId,
          key: headers.idempotencyKey,
          changes: payload.changes,
        }),
      save: ({ params, headers, payload }) =>
        Effect.gen(function* () {
          const expectedEtag = yield* Schema.decodeUnknownEffect(Schema.UndefinedOr(Schemas.Etag))(
            headers.expectedEtag,
          ).pipe(Effect.mapError(() => new Problems.InvalidRequestProblem()));
          return yield* notebooks.Save({
            id: params.notebookId,
            key: headers.idempotencyKey,
            expectedEtag,
            ...payload,
          });
        }),
      update: ({ params, headers, payload }) => {
        if (payload.path !== undefined || payload.name === undefined) return unsupportedOperation();
        return notebooks.Rename({
          id: params.notebookId,
          key: headers.idempotencyKey,
          name: payload.name,
        });
      },
      delete: ({ params, headers }) =>
        notebooks.Delete({
          id: params.notebookId,
          key: headers.idempotencyKey,
        }),
      open: unsupportedOperation,
      reply: ({ params, headers, payload }) =>
        notebooks.Reply({
          id: params.notebookId,
          key: headers.idempotencyKey,
          input: params.inputId,
          value: payload.value,
        }),
      interrupt: ({ params, headers }) =>
        notebooks.Interrupt({
          id: params.notebookId,
          key: headers.idempotencyKey,
        }),
      cancel: Effect.fnUntraced(function* ({ params, headers }) {
        const result = yield* notebooks.Cancel({
          id: params.notebookId,
          key: headers.idempotencyKey,
          run: params.runId,
        });
        return result.run;
      }),
      restart: ({ params, headers }) =>
        notebooks.Restart({ id: params.notebookId, key: headers.idempotencyKey }),
      run: ({ params, headers, payload }) =>
        notebooks.Run({
          id: params.notebookId,
          key: headers.idempotencyKey,
          cells: payload.cells,
        }),
      execute: ({ params, headers, payload }) =>
        notebooks.Execute({
          id: params.notebookId,
          key: headers.idempotencyKey,
          code: payload.code,
        }),
      start: Effect.fnUntraced(function* ({ params, headers, payload }) {
        const result = yield* notebooks.Start({
          id: params.notebookId,
          key: headers.idempotencyKey,
          ...payload,
        });

        return result.started
          ? { status: 202 as const, body: result.runtime }
          : { status: 200 as const, body: result.runtime };
      }),
      stop: ({ params, headers }) =>
        notebooks.Stop({ id: params.notebookId, key: headers.idempotencyKey }),
    });
  }),
);

/**
 * Mounts the host API at `/api/marimo/v1` on an Effect HTTP router.
 *
 * Supply the same host layer used for registration and `HostToken` middleware
 * to authenticate requests. Follow the notebook or catalog stream for runtime
 * state changes after a command is accepted.
 *
 * @example
 * Serve notebooks without compute. Pass requests to the returned `handler`
 * and call `dispose()` at shutdown.
 *
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import * as Host from "@marimo-team/host";
 * import type * as Protocol from "@marimo-team/host-protocol";
 * import { Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 * import { HttpRouter, HttpServer } from "effect/http";
 *
 * function makeApp(auth: Layer.Layer<Protocol.Host.HostToken>) {
 *   const routes = Host.routes.pipe(
 *     Layer.provide(Host.layer),
 *     Layer.provide([
 *       auth,
 *       Host.Runtimes.layerUnavailable,
 *       SqliteClient.layer({ filename: ":memory:" }),
 *       Digest.layerWebCrypto,
 *       SecureRandom.layerWebCrypto,
 *       HttpServer.layerServices,
 *     ]),
 *   );
 *   return HttpRouter.toWebHandler(routes);
 * }
 * ```
 */
export const routes = HttpApiBuilder.layer(api).pipe(
  Layer.provide(
    Layer.merge(hostRoutes, notebookRoutes).pipe(
      Layer.provide(Protocol.Host.RequestValidation.layer),
    ),
  ),
);
