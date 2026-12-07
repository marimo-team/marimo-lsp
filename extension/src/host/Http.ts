/**
 * The marimo host protocol, served over HTTP from the Pyodide host.
 *
 * Each handler encodes its decoded request as the call that marimo's
 * transport-free `dispatch` reads, and decodes the reply as the endpoint's
 * success or one of its problems. The two streams forward the host's
 * encoded events. The protocol's own request validation and token check
 * guard every endpoint; the token is compared in constant time.
 *
 * Ported from akan's `Http.ts`: the fallback route, the 15-second ping, and
 * the answer for a defect are the same.
 */
import * as Host from "@marimo-team/host-protocol/Host";
import * as Notebook from "@marimo-team/host-protocol/Notebook";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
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
import {
  HttpApi,
  HttpApiBuilder,
  type HttpApiEndpoint,
  HttpApiSecurity,
} from "effect/http-api";

import * as Bridge from "./Bridge.ts";

interface Call {
  readonly params?: Record<string, string>;
  readonly headers: {
    readonly idempotencyKey: string;
    readonly expectedEtag?: string | undefined;
  };
  readonly body?: unknown;
}

const internal = (detail: string) => new Problems.InternalProblem({ detail });

const decodeProblem = Schema.decodeUnknownOption(
  Schema.toCodecJson(Problems.Problem),
);

/**
 * Decodes a problem the host answered with.
 *
 * The host serves this same contract, so a problem it cannot decode is a
 * defect of the host, answered as `internal`.
 */
const problemOf = (reply: Bridge.Reply) =>
  Option.getOrElse(decodeProblem(reply.body), () =>
    internal(`The host answered ${reply.status} with an unknown problem.`),
  );

/** Decodes a reply's body as one success schema. */
const body =
  <A, I>(schema: Schema.Codec<A, I>) =>
  (reply: Bridge.Reply) =>
    Schema.decodeUnknownOption(Schema.toCodecJson(schema))(reply.body);

/**
 * Serves `endpoint` as the host's `operation`, reading a success with
 * `success`. The endpoint names the types: its problems are the host's.
 */
const forward = <Endpoint extends HttpApiEndpoint.Constraint>(
  bridge: Bridge.Interface,
  _endpoint: Endpoint,
  operation: string,
  success: (
    reply: Bridge.Reply,
  ) => Option.Option<HttpApiEndpoint.Success<Endpoint>["Type"]>,
) =>
  Effect.fnUntraced(function* (call: Call) {
    const { idempotencyKey, expectedEtag } = call.headers;
    const reply = yield* bridge.call({
      operation,
      ...(call.params === undefined ? {} : { params: call.params }),
      headers: {
        "idempotency-key": idempotencyKey,
        ...(expectedEtag === undefined ? {} : { "if-match": expectedEtag }),
      },
      ...(call.body === undefined ? {} : { body: call.body }),
    });
    const value = reply.status < 300 ? success(reply) : Option.none();
    if (Option.isSome(value)) return value.value;
    const problem =
      reply.status < 300
        ? internal(
            `The host answered ${reply.status} with a body this protocol does not read.`,
          )
        : problemOf(reply);
    // The host serves this endpoint's contract. The cast names its errors,
    // which the handler's type needs even where lint calls it unnecessary.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-assertion
    const failure = problem as HttpApiEndpoint.Error<Endpoint>["Type"];
    return yield* Effect.fail(failure);
  });

const encode = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.encodeUnknownSync(Schema.toCodecJson(schema));
const encodeCreate = encode(Schemas.CreateNotebookRequest);
const encodeEdit = encode(Schemas.EditRequest);
const encodeReply = encode(Schemas.InputReplyRequest);
const encodeRun = encode(Schemas.RunRequest);
const encodeExecute = encode(Schemas.ExecuteRequest);
const encodeStart = encode(Schemas.StartRuntimeRequest);
const encodeSave = encode(Schemas.SaveRequest);
const encodeUpdate = encode(Schemas.UpdateNotebookRequest);

/** `runtime.start` answers 200 with the runtime it found, 202 with one it started. */
const started = (reply: Bridge.Reply) =>
  Option.map(body(Schemas.Runtime)(reply), (runtime) =>
    reply.status === 202
      ? { status: 202 as const, body: runtime }
      : { status: 200 as const, body: runtime },
  );

/**
 * Opens one of the host's streams for a response.
 *
 * A stream the host refuses fails here, so the client is answered with the
 * problem instead of an empty stream.
 */
const follow = <A, I, Endpoint extends HttpApiEndpoint.Constraint>(
  bridge: Bridge.Interface,
  endpoint: Endpoint,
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
      // As in forward: the cast names the endpoint's errors.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-assertion
      const failure = problemOf(
        reply,
      ) as HttpApiEndpoint.Error<Endpoint>["Type"];
      return yield* Effect.fail(failure);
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
      create: (request) =>
        forward(
          bridge,
          Host.Create,
          "notebook.create",
          body(Schemas.Notebook),
        )({
          headers: request.headers,
          body: encodeCreate(request.payload),
        }),
      events: (request) =>
        follow(bridge, Host.Events, Host.StreamEvent, {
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
    const notebook = (request: {
      readonly params: { readonly notebookId: string };
    }) => ({
      notebook_id: request.params.notebookId,
    });
    return handlers.handleAll({
      delete: (request) =>
        forward(bridge, Notebook.Delete, "notebook.delete", () =>
          Option.some(undefined),
        )({
          params: notebook(request),
          headers: request.headers,
        }),
      edit: (request) =>
        forward(
          bridge,
          Notebook.Edit,
          "notebook.edit",
          body(Schemas.EditResponse),
        )({
          params: notebook(request),
          headers: request.headers,
          body: encodeEdit(request.payload),
        }),
      events: (request) =>
        follow(bridge, Notebook.Events, Notebook.StreamEvent, {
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
      open: (request) =>
        forward(
          bridge,
          Notebook.Open,
          "notebook.open",
          body(Schemas.OpenNotebookResponse),
        )({
          params: notebook(request),
          headers: request.headers,
        }),
      reply: (request) =>
        forward(
          bridge,
          Notebook.Reply,
          "input.reply",
          body(Schemas.Input),
        )({
          params: {
            notebook_id: request.params.notebookId,
            input_id: request.params.inputId,
          },
          headers: request.headers,
          body: encodeReply(request.payload),
        }),
      interrupt: (request) =>
        forward(
          bridge,
          Notebook.Interrupt,
          "runtime.interrupt",
          body(Schemas.Runtime),
        )({
          params: notebook(request),
          headers: request.headers,
        }),
      cancel: (request) =>
        forward(
          bridge,
          Notebook.Cancel,
          "runtime.cancel",
          body(Schemas.Run),
        )({
          params: {
            notebook_id: request.params.notebookId,
            run_id: request.params.runId,
          },
          headers: request.headers,
        }),
      restart: (request) =>
        forward(
          bridge,
          Notebook.Restart,
          "runtime.restart",
          body(Schemas.Runtime),
        )({
          params: notebook(request),
          headers: request.headers,
        }),
      run: (request) =>
        forward(
          bridge,
          Notebook.Run,
          "runtime.run",
          body(Schemas.Run),
        )({
          params: notebook(request),
          headers: request.headers,
          body: encodeRun(request.payload),
        }),
      execute: (request) =>
        forward(
          bridge,
          Notebook.Execute,
          "runtime.execute",
          body(Schemas.Run),
        )({
          params: notebook(request),
          headers: request.headers,
          body: encodeExecute(request.payload),
        }),
      start: (request) =>
        forward(
          bridge,
          Notebook.Start,
          "runtime.start",
          started,
        )({
          params: notebook(request),
          headers: request.headers,
          body: encodeStart(request.payload),
        }),
      stop: (request) =>
        forward(
          bridge,
          Notebook.Stop,
          "runtime.stop",
          body(Schemas.Runtime),
        )({
          params: notebook(request),
          headers: request.headers,
        }),
      save: (request) =>
        forward(
          bridge,
          Notebook.Save,
          "notebook.save",
          body(Schemas.EditResponse),
        )({
          params: notebook(request),
          headers: request.headers,
          body: encodeSave(request.payload),
        }),
      update: (request) =>
        forward(
          bridge,
          Notebook.Update,
          "notebook.update",
          body(Schemas.Notebook),
        )({
          params: notebook(request),
          headers: request.headers,
          body: encodeUpdate(request.payload),
        }),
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
          HttpServerRespondable.toResponse(internal("The host failed.")),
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
