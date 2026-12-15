/**
 * Exchanges Language Server Protocol messages with a child process over stdio.
 * @module
 */
import {
  Cause,
  Context,
  Data,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  FiberSet,
  Layer,
  Queue,
  type Scope,
  Stream,
} from "effect";
import type { ChildProcess } from "effect/process";
import * as Lsp from "vscode-languageserver-protocol";

import * as Framing from "./Framing.ts";

/** Reports which request or notification failed and preserves the server's response. */
export class MessageError extends Data.TaggedError("Protocol.MessageError")<{
  readonly method: string;
  readonly cause: unknown;
}> {
  get code() {
    if (this.cause instanceof Lsp.ResponseError) {
      return this.cause.code;
    }
    return undefined;
  }

  override get message() {
    if (this.code === Lsp.ErrorCodes.PendingResponseRejected) {
      return `The server disconnected before replying to ${this.method}.`;
    }
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.method} failed. ${detail}`;
  }
}

/** Exchanges messages before, during, and after the initialization handshake. */
export interface Interface {
  /** Sends a request and cancels it if the requesting fiber is interrupted. */
  readonly request: <P, R, E>(
    type: Lsp.RequestType<P, R, E>,
    params: NoInfer<Lsp.RequestParam<P>>,
  ) => Effect.Effect<R, MessageError>;

  /** Completes once the notification has been written, without waiting for a reply. */
  readonly notify: <P>(
    type: Lsp.NotificationType<P>,
    params: NoInfer<Lsp.RequestParam<P>>,
  ) => Effect.Effect<void, MessageError>;

  /**
   * Starts buffering notifications as soon as the subscription is acquired.
   *
   * Subscribe once per method, before sending anything that can trigger a
   * notification. Closing the subscription scope removes the listener.
   */
  readonly subscribe: <P>(
    type: Lsp.NotificationType<P>,
  ) => Effect.Effect<Stream.Stream<P>, never, Scope.Scope>;

  /** Completes when the server disconnects or the connection is disposed. */
  readonly closed: Effect.Effect<void>;

  /**
   * Handles requests from the server for the lifetime of the caller's scope.
   *
   * Register one handler per method. Closing the scope removes the handler and
   * interrupts pending calls. Fail with a ResponseError to send an LSP error.
   */
  readonly onRequest: <P, A, E, R>(
    type: Lsp.RequestType<P, A, E>,
    handle: (
      params: NoInfer<P>,
    ) => Effect.Effect<NoInfer<A>, Lsp.ResponseError<NoInfer<E>>, R>,
  ) => Effect.Effect<void, never, Scope.Scope | R>;

  /** Requests a graceful exit. Only an initialized connection should run this effect. */
  readonly shutdown: Effect.Effect<void>;
}

/** Shares the transport with handlers that must be ready before initialization. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Protocol",
) {}

// LSP descriptors carry the payload type but have no runtime decoder.
// Keep that trust boundary here, after dispatch by method or request ID.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
function payload<A>(value: unknown): A {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as A;
}

/** Starts the server and listens for messages until the layer closes. */
export const layer = (command: ChildProcess.Command) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const child = yield* command;
      yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          Effect.logDebug("Language server stderr").pipe(
            Effect.annotateLogs({ pid: child.pid, line }),
          ),
        ),
        Effect.ignore({ log: true }),
        Effect.forkScoped,
      );

      const disconnected = yield* Deferred.make<void>();
      const closed = Deferred.await(disconnected);
      const outgoing = yield* Effect.acquireRelease(
        Queue.unbounded<Stream.Stream<Uint8Array>>(),
        Queue.shutdown,
      );
      const pending = new Map<number, Deferred.Deferred<Lsp.ResponseMessage>>();
      const running = yield* FiberMap.make<string | number>();
      const handlers = new Map<
        string,
        (id: string | number, params: unknown) => void
      >();
      const listeners = new Map<string, (params: unknown) => void>();
      let sequence = 0;

      const send = (message: object) =>
        Queue.offer(outgoing, Stream.succeed(Framing.encode(message)));

      const receive = Effect.fnUntraced(function* (message: Lsp.Message) {
        if (Lsp.Message.isResponse(message)) {
          const response =
            typeof message.id === "number" && pending.get(message.id);
          if (response) yield* Deferred.succeed(response, message);
        } else if (Lsp.Message.isRequest(message) && message.id !== null) {
          const handler = handlers.get(message.method);
          if (handler) {
            handler(message.id, message.params);
          } else {
            yield* send({
              id: message.id,
              error: {
                code: Lsp.ErrorCodes.MethodNotFound,
                message: message.method,
              },
            });
          }
        } else if (Lsp.Message.isNotification(message)) {
          if (message.method === "$/cancelRequest") {
            const { id } = payload<{ id: string | number }>(message.params);
            yield* FiberMap.remove(running, id).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
          } else {
            listeners.get(message.method)?.(message.params);
          }
        }
      });

      const write = Stream.fromQueue(outgoing).pipe(
        Stream.flatten,
        Stream.run(child.stdin),
      );
      yield* child.stdout.pipe(
        Framing.decode,
        Stream.runForEach(receive),
        Effect.raceFirst(write),
        Effect.ensuring(Deferred.succeed(disconnected, undefined)),
        Effect.ensuring(FiberMap.clear(running)),
        Effect.ignore({ log: true }),
        Effect.forkScoped,
      );

      const wait = <A>(method: string, deferred: Deferred.Deferred<A>) =>
        Effect.raceFirst(
          Deferred.await(deferred),
          Effect.flatMap(
            closed,
            () =>
              new MessageError({
                method,
                cause: new Lsp.ResponseError(
                  Lsp.ErrorCodes.PendingResponseRejected,
                  "Disconnected",
                ),
              }),
          ),
        );

      const request = Effect.fn("Protocol.request")(function* <R>(
        {
          method,
        }: Lsp.RequestType<unknown, R, unknown> | Lsp.RequestType0<R, unknown>,
        params?: unknown,
      ) {
        const id = ++sequence;
        const response = yield* Deferred.make<Lsp.ResponseMessage>();
        pending.set(id, response);
        const { error, result } = yield* send({ method, id, params }).pipe(
          Effect.andThen(wait(method, response)),
          Effect.onInterrupt(() =>
            send({ method: "$/cancelRequest", params: { id } }),
          ),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        );
        if (error) {
          return yield* new MessageError({
            method,
            cause: new Lsp.ResponseError(error.code, error.message, error.data),
          });
        }
        return payload<R>(result);
      });

      const notify = Effect.fn("Protocol.notify")(function* (
        { method }: Lsp.NotificationType<unknown> | Lsp.NotificationType0,
        params?: unknown,
      ) {
        const written = yield* Deferred.make<void>();
        // The stdin sink pulls the next element after writing the frame.
        yield* Queue.offer(
          outgoing,
          Stream.concat(
            Stream.succeed(Framing.encode({ method, params })),
            Stream.fromEffectDrain(Deferred.succeed(written, undefined)),
          ),
        );
        yield* wait(method, written);
      });

      const subscribe = Effect.fn("Protocol.subscribe")(function* <P>(
        type: Lsp.NotificationType<P>,
      ) {
        const queue = yield* Effect.acquireRelease(
          Queue.unbounded<P>(),
          Queue.shutdown,
        );
        listeners.set(type.method, (params) =>
          Queue.offerUnsafe(queue, payload<P>(params)),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => listeners.delete(type.method)),
        );
        return Stream.fromQueue(queue).pipe(Stream.interruptWhen(closed));
      });

      const onRequest = Effect.fn("Protocol.onRequest")(function* <P, A, E, R>(
        type: Lsp.RequestType<P, A, E>,
        handle: (
          params: NoInfer<P>,
        ) => Effect.Effect<NoInfer<A>, Lsp.ResponseError<NoInfer<E>>, R>,
      ) {
        const run = yield* FiberSet.makeRuntime<R>();
        handlers.set(type.method, (id, params) => {
          const fiber = run(
            Effect.suspend(() => handle(payload<P>(params))).pipe(
              Effect.onExit((exit) => {
                if (Exit.isSuccess(exit))
                  return send({ id, result: exit.value ?? null });
                const failure = Cause.squash(exit.cause);
                const error = Cause.hasInterruptsOnly(exit.cause)
                  ? new Lsp.ResponseError(
                      Lsp.LSPErrorCodes.RequestCancelled,
                      "Request cancelled",
                    )
                  : failure instanceof Lsp.ResponseError
                    ? failure
                    : new Lsp.ResponseError(
                        Lsp.ErrorCodes.InternalError,
                        String(failure),
                      );
                return send({ id, error: error.toJson() });
              }),
            ),
          );
          FiberMap.setUnsafe(running, id, fiber);
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => handlers.delete(type.method)),
        );
      });

      // Give the server time to exit normally before the process finalizer runs.
      const shutdown = Effect.gen(function* () {
        if (Deferred.isDoneUnsafe(disconnected)) return;
        yield* request(Lsp.ShutdownRequest.type);
        yield* notify(Lsp.ExitNotification.type);
        yield* child.exitStatus;
      }).pipe(
        Effect.interruptible,
        Effect.timeout("2 seconds"),
        Effect.ignore({ log: true }),
      );

      return Service.of({
        request,
        notify,
        subscribe,
        onRequest,
        closed,
        shutdown,
      });
    }),
  );
