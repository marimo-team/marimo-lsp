/**
 * The marimo host protocol, served over HTTP from the Pyodide host.
 *
 * The protocol's own request validation and token check guard every
 * endpoint; the token is compared in constant time. A validated request is
 * forwarded as the call that marimo's transport-free `dispatch` reads, and
 * its reply is answered as the host gave it: the host serves this same
 * contract. The two streams forward the host's events.
 *
 * Ported from akan's `Http.ts`: the fallback route, the 15-second ping, and
 * the answer for a defect are the same.
 */
import * as Host from "@marimo-team/host-protocol/Host";
import * as Notebook from "@marimo-team/host-protocol/Notebook";
import * as Problems from "@marimo-team/host-protocol/Problems";
import {
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import { Mac } from "effect/crypto";
import {
  HttpBody,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import type { HttpMethod } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiSecurity } from "effect/http-api";

import * as Bridge from "./Bridge.ts";

/** Answers with the host's reply as it is. */
const respond = (reply: Bridge.Reply) =>
  reply.status === 204
    ? HttpServerResponse.empty()
    : HttpServerResponse.jsonUnsafe(reply.body, {
        status: reply.status,
        contentType:
          reply.status >= 400 ? "application/problem+json" : "application/json",
      });

interface Request {
  readonly params?: {
    readonly notebookId?: string;
    readonly inputId?: string;
    readonly runId?: string;
  };
  readonly request: HttpServerRequest.HttpServerRequest;
}

/** Serves an endpoint as the host's `operation`. */
const forward = (bridge: Bridge.Interface, operation: string) =>
  Effect.fnUntraced(function* ({ params, request }: Request) {
    // The endpoint has read and validated the body, which the request keeps.
    const text = yield* Effect.orDie(request.text);
    const reply = yield* bridge.call({
      operation,
      params: {
        notebook_id: params?.notebookId,
        input_id: params?.inputId,
        run_id: params?.runId,
      },
      headers: {
        "idempotency-key": request.headers["idempotency-key"],
        "if-match": request.headers["if-match"],
      },
      body: text === "" ? undefined : JSON.parse(text),
    });
    return respond(reply);
  });

/**
 * Opens one of the host's streams for a response, or answers with the
 * problem the host refused it with.
 */
const follow = <A, I>(
  bridge: Bridge.Interface,
  events: Schema.Codec<A, I>,
  options: Bridge.SubscribeOptions,
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { reply, events: raw } = yield* bridge
      .subscribe(options)
      .pipe(Scope.provide(scope));
    if (reply.status !== 200) {
      yield* Scope.close(scope, Exit.void);
      return respond(reply);
    }
    const decode = Schema.decodeUnknownOption(Schema.toCodecJson(events));
    return raw.pipe(
      Stream.map((event) => decode(event)),
      Stream.filter(Option.isSome),
      Stream.map((event) => event.value),
      Stream.ensuring(Scope.close(scope, Exit.void)),
    );
  });

/** Answers the endpoints of the host and its catalog. */
const host = HttpApiBuilder.group(
  Host.Api,
  "Host",
  Effect.fnUntraced(function* (handlers) {
    const bridge = yield* Bridge.Service;
    return handlers.handleAll({
      create: forward(bridge, "notebook.create"),
      events: (request) =>
        follow(bridge, Host.StreamEvent, {
          cursor: request.headers.cursor,
          kinds: request.query.kinds,
        }),
    });
  }),
);

/** Answers the endpoints of one notebook. */
const notebooks = HttpApiBuilder.group(
  Host.Api,
  "Notebook",
  Effect.fnUntraced(function* (handlers) {
    const bridge = yield* Bridge.Service;
    return handlers.handleAll({
      delete: forward(bridge, "notebook.delete"),
      edit: forward(bridge, "notebook.edit"),
      events: (request) =>
        follow(bridge, Notebook.StreamEvent, {
          notebookId: request.params.notebookId,
          cursor: request.headers.cursor,
          kinds: request.query.kinds,
          runId: request.query.runId,
          attachment: {
            identity: request.headers.attachmentIdentity,
            kind: request.headers.attachmentKind,
            name: request.headers.attachmentName,
          },
        }),
      open: forward(bridge, "notebook.open"),
      reply: forward(bridge, "input.reply"),
      interrupt: forward(bridge, "runtime.interrupt"),
      cancel: forward(bridge, "runtime.cancel"),
      restart: forward(bridge, "runtime.restart"),
      run: forward(bridge, "runtime.run"),
      execute: forward(bridge, "runtime.execute"),
      start: forward(bridge, "runtime.start"),
      stop: forward(bridge, "runtime.stop"),
      save: forward(bridge, "notebook.save"),
      update: forward(bridge, "notebook.update"),
    });
  }),
);

const encoder = new TextEncoder();

/** Returns whether a request's credential is the host's token. */
const admits = (token: Redacted.Redacted, credential: Redacted.Redacted) =>
  Mac.timingSafeEqual(
    encoder.encode(Redacted.value(credential)),
    encoder.encode(Redacted.value(token)),
  );

const unauthorized = () =>
  new Problems.UnauthorizedProblem({
    detail: "Send the host record's token as a bearer credential.",
  });

const authorization = (token: Redacted.Redacted) =>
  Layer.succeed(
    Host.HostToken,
    Host.HostToken.of({
      hostToken: (httpEffect, options) =>
        admits(token, options.credential)
          ? httpEffect
          : Effect.fail(unauthorized()),
    }),
  );

/** The path and method of each endpoint. */
const routes = (() => {
  const found: Array<{ path: RegExp; method: HttpMethod.HttpMethod }> = [];
  HttpApi.reflect(Host.Api, {
    onGroup: () => {},
    onEndpoint: (options) => {
      const path = options.endpoint.path.replaceAll(/:[^/]+/g, "([^/]+)");
      found.push({
        path: new RegExp(`^${path}/?$`),
        method: options.endpoint.method,
      });
    },
  });
  return found;
})();

/**
 * Answers a request that no endpoint does: `unauthorized` without the token,
 * `method-not-allowed` on a path the protocol has, and `not-found` elsewhere.
 */
const fallback = (token: Redacted.Redacted) =>
  HttpRouter.add(
    "*",
    "*",
    Effect.gen(function* () {
      const credential = yield* HttpApiBuilder.securityDecode(
        HttpApiSecurity.bearer,
      );
      if (!admits(token, credential)) {
        return yield* HttpServerRespondable.toResponse(unauthorized());
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const path = new URL(request.url, "http://localhost").pathname;
      const allowed = routes.flatMap((route) =>
        route.path.test(path) ? [route.method] : [],
      );
      if (allowed.length === 0) {
        return yield* HttpServerRespondable.toResponse(
          new Problems.NotFoundProblem({ detail: "No such route." }),
        );
      }
      const response = yield* HttpServerRespondable.toResponse(
        new Problems.MethodNotAllowedProblem({
          detail: `${path} answers ${allowed.join(", ")}.`,
        }),
      );
      return HttpServerResponse.setHeader(
        response,
        "allow",
        allowed.join(", "),
      );
    }),
  );

const ping = encoder.encode(": ping\n\n");

/** Sends each event stream a `: ping` comment every fifteen seconds. */
const keepAlive = HttpRouter.middleware(
  (httpEffect) =>
    Effect.map(httpEffect, (response) => {
      const body = response.body;
      if (body._tag !== "Stream" || body.contentType !== "text/event-stream") {
        return response;
      }
      const pings = Stream.tick("15 seconds").pipe(
        Stream.drop(1),
        Stream.map(() => ping),
      );
      return HttpServerResponse.setBody(
        response,
        HttpBody.stream(
          Stream.merge(body.stream, pings, { haltStrategy: "left" }),
          body.contentType,
        ),
      );
    }),
  { global: true },
);

/** Answers a defect of the host, or a body that is not JSON, with a problem. */
const problems = HttpRouter.middleware(
  (httpEffect) =>
    httpEffect.pipe(
      Effect.flatMap((response) =>
        response.status === 415
          ? HttpServerRespondable.toResponse(
              new Problems.InvalidRequestProblem({
                detail: "The request's body must be JSON.",
              }),
            )
          : Effect.succeed(response),
      ),
      Effect.catchDefect((defect) =>
        Effect.andThen(
          Effect.logError("The host failed to answer a request", defect),
          HttpServerRespondable.toResponse(
            new Problems.InternalProblem({ detail: "The host failed." }),
          ),
        ),
      ),
    ),
  { global: true },
);

/**
 * Serves the protocol from the Pyodide host. A request must carry `token`,
 * the host record's token, as its bearer credential.
 */
export const layer = (token: Redacted.Redacted) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(Host.Api).pipe(
      Layer.provide([host, notebooks]),
      Layer.provide([Host.RequestValidation.layer, authorization(token)]),
    ),
    fallback(token),
  ).pipe(Layer.provide([keepAlive, problems]));
