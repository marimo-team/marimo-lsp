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
  Latch,
  Layer,
  Option,
  Predicate,
  Queue,
  type Scope,
  Stream,
} from "effect";
import type { ChildProcess } from "effect/process";

import * as Lsp from "../Lsp.ts";
import * as Framing from "./Framing.ts";

/** Reports which request or notification failed and preserves the server's response. */
export class MessageError extends Data.TaggedError("Protocol.MessageError")<{
  readonly method: string;
  readonly cause: Framing.ResponseError;
}> {
  get code() {
    return this.cause.code;
  }

  override get message() {
    if (this.code === Lsp.ErrorCodes.PendingResponseRejected) {
      return `The server disconnected before replying to ${this.method}.`;
    }
    return `${this.method} failed. ${this.cause.message}`;
  }
}

type Handler<M extends keyof Lsp.Requests, R> = (
  params: Lsp.Requests[M]["params"],
) => Effect.Effect<
  Lsp.Requests[M]["result"],
  Framing.ResponseError & { data?: Lsp.Requests[M]["error"] },
  R
>;

/** Exchanges messages before, during, and after the initialization handshake. */
export interface Interface {
  /** Sends a request and cancels it if the requesting fiber is interrupted. */
  readonly request: <M extends keyof Lsp.Requests>(
    method: M,
    params: Lsp.Requests[M]["params"],
  ) => Effect.Effect<Lsp.Requests[M]["result"], MessageError>;

  /** Completes once the notification has been written, without waiting for a reply. */
  readonly notify: <M extends keyof Lsp.Notifications>(
    method: M,
    params: Lsp.Notifications[M],
  ) => Effect.Effect<void, MessageError>;

  /**
   * Starts buffering notifications as soon as the subscription is acquired.
   *
   * Subscribe once per method, before sending anything that can trigger a
   * notification. Closing the subscription scope removes the listener.
   */
  readonly subscribe: <M extends keyof Lsp.Notifications>(
    method: M,
  ) => Effect.Effect<Stream.Stream<Lsp.Notifications[M]>, never, Scope.Scope>;

  /** Completes when the server disconnects or the connection is disposed. */
  readonly closed: Effect.Effect<void>;

  /**
   * Handles requests from the server for the lifetime of the caller's scope.
   *
   * Register one handler per method. Closing the scope removes the handler and
   * interrupts pending calls. Fail with `{ code, message, data? }` to send an LSP error.
   */
  readonly onRequest: <M extends keyof Lsp.Requests, R>(
    method: M,
    handle: Handler<M, R>,
  ) => Effect.Effect<void, never, Scope.Scope | R>;

  /** Requests a graceful exit. Only an initialized connection should run this effect. */
  readonly shutdown: Effect.Effect<void>;
}

/** Shares the transport with handlers that must be ready before initialization. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Protocol",
) {}

// LSP declarations describe the payload but have no runtime decoder.
// Keep that trust boundary here, after dispatch by method or request ID.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
function payload<A>(value: unknown): A {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as A;
}

function writeError(method: string, message: string) {
  return new MessageError({
    method,
    cause: { code: Lsp.ErrorCodes.MessageWriteError, message },
  });
}

function encodeCall(method: string, params: unknown, id?: number) {
  return Effect.try({
    try: () => Framing.encode({ method, params, id }),
    catch: (cause) => writeError(method, String(cause)),
  });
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

      const disconnected = yield* Latch.make();
      const closed = disconnected.await;
      const outgoing = yield* Queue.unbounded<Uint8Array | Latch.Latch>();
      const pending = new Map<
        Framing.Response["id"],
        Deferred.Deferred<Framing.Response>
      >();
      const running = yield* FiberMap.make<string | number>();
      const handlers = new Map<
        string,
        (id: string | number, params: unknown) => void
      >();
      const listeners = new Map<string, (params: unknown) => void>();
      let sequence = 0;

      // An unencodable handler result must still settle the server's request.
      const respond = (message: Omit<Framing.Response, "jsonrpc">) => {
        let bytes;
        try {
          bytes = Framing.encode(message);
        } catch {
          bytes = Framing.encode({
            id: message.id,
            error: {
              code: Lsp.ErrorCodes.InternalError,
              message: "Could not encode response",
            },
          });
        }
        return Queue.offer(outgoing, bytes);
      };

      const receive = Effect.fnUntraced(function* (message: Framing.Message) {
        if (message.method === undefined) {
          const response = pending.get(message.id);
          if (response) yield* Deferred.succeed(response, message);
        } else if (message.id !== undefined) {
          const { id, method, params } = message;
          const handler = handlers.get(method);
          if (!handler) {
            yield* respond({
              id,
              error: { code: Lsp.ErrorCodes.MethodNotFound, message: method },
            });
          } else if (!Predicate.isObject(params)) {
            yield* respond({
              id,
              error: {
                code: Lsp.ErrorCodes.InvalidParams,
                message: `Expected named parameters for ${method}`,
              },
            });
          } else {
            handler(id, params);
          }
        } else if (message.method === "$/cancelRequest") {
          if (!Framing.isCancellation(message.params)) return;
          yield* FiberMap.remove(running, message.params.id).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
        } else {
          listeners.get(message.method)?.(message.params);
        }
      });

      // A notification's acknowledgement follows its frame. The sink only
      // pulls it after accepting the previous write, including backpressure.
      const nextFrame = Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(outgoing);
          if (item instanceof Uint8Array) return item;
          yield* item.open;
        }
      });
      const write = Stream.fromEffectRepeat(nextFrame).pipe(
        Stream.run(child.stdin),
        // On exit, stdin can close before we finish dispatching buffered replies.
        // Let stdout reach EOF first, with a grace period for a broken pipe
        // where the server keeps stdout open.
        Effect.tapError(() => Effect.sleep("2 seconds")),
      );
      const read = child.stdout.pipe(
        Framing.decode,
        Stream.runForEach(receive),
      );
      yield* Effect.raceAllFirst([read, write, closed]).pipe(
        Effect.ensuring(Queue.shutdown(outgoing)),
        Effect.ensuring(disconnected.open),
        Effect.ensuring(FiberMap.clear(running)),
        Effect.ignore({ log: true }),
        Effect.forkScoped({ startImmediately: true }),
      );

      const disconnectedError = {
        code: Lsp.ErrorCodes.PendingResponseRejected,
        message: "Disconnected",
      };
      const wait = <A>(method: string, reply: Effect.Effect<A>) =>
        Effect.raceFirst(
          reply,
          Effect.flatMap(
            closed,
            () => new MessageError({ method, cause: disconnectedError }),
          ),
        );

      const request = Effect.fn("Protocol.request")(function* <
        M extends keyof Lsp.Requests,
      >(method: M | "shutdown", params?: unknown) {
        const id = ++sequence;
        const response = yield* Deferred.make<Framing.Response>();
        const frame = yield* encodeCall(method, params, id);
        pending.set(id, response);
        const { error, result } = yield* Queue.offer(outgoing, frame).pipe(
          Effect.andThen(wait(method, Deferred.await(response))),
          Effect.onInterrupt(() =>
            Queue.offer(
              outgoing,
              Framing.encode({ method: "$/cancelRequest", params: { id } }),
            ),
          ),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        );
        // An identifiable but invalid reply only fails the matching request.
        if ((result === undefined) === (error === undefined)) {
          return yield* new MessageError({
            method,
            cause: {
              code: Lsp.ErrorCodes.MessageReadError,
              message: "Expected exactly one of result or error",
            },
          });
        }
        if (error) {
          return yield* new MessageError({ method, cause: error });
        }
        return payload<Lsp.Requests[M]["result"]>(result);
      });

      const notify = Effect.fn("Protocol.notify")(function* (
        method: keyof Lsp.Notifications | "exit",
        params?: unknown,
      ) {
        const written = yield* Latch.make();
        yield* Queue.offerAll(outgoing, [
          yield* encodeCall(method, params),
          written,
        ]);
        // Notebook finalizers wait for their writes. A server that stops
        // reading stdin must not block teardown or leave the session out of sync.
        yield* wait(method, written.await).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.andThen(
                disconnected.open,
                writeError(method, "Timed out writing to the language server"),
              ),
          }),
        );
      });

      const subscribe = Effect.fn("Protocol.subscribe")(function* <
        M extends keyof Lsp.Notifications,
      >(method: M) {
        const queue = yield* Effect.acquireRelease(
          Queue.unbounded<Lsp.Notifications[M]>(),
          Queue.shutdown,
        );
        listeners.set(method, (params) =>
          Queue.offerUnsafe(queue, payload<Lsp.Notifications[M]>(params)),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => listeners.delete(method)),
        );
        return Stream.fromQueue(queue).pipe(Stream.interruptWhen(closed));
      });

      const onRequest = Effect.fn("Protocol.onRequest")(function* <
        M extends keyof Lsp.Requests,
        R,
      >(method: M, handle: Handler<M, R>) {
        const run = yield* FiberSet.makeRuntime<R>();
        handlers.set(method, (id, params) => {
          const reply = Effect.suspend(() =>
            handle(payload<Lsp.Requests[M]["params"]>(params)),
          ).pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit))
                return respond({ id, result: exit.value ?? null });
              const failure = Option.getOrUndefined(
                Cause.findErrorOption(exit.cause),
              );
              if (failure) {
                const { code, message, data } = failure;
                return respond({ id, error: { code, message, data } });
              }
              const error = Cause.hasInterruptsOnly(exit.cause)
                ? {
                    code: Lsp.ErrorCodes.RequestCancelled,
                    message: "Request cancelled",
                  }
                : {
                    code: Lsp.ErrorCodes.InternalError,
                    message: Cause.pretty(exit.cause),
                  };
              return respond({ id, error });
            }),
          );
          FiberMap.setUnsafe(running, id, run(reply));
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => handlers.delete(method)),
        );
      });

      // Give the server time to exit normally before the process finalizer runs.
      const shutdown = Effect.gen(function* () {
        if (disconnected.isOpen()) return;
        yield* request("shutdown");
        yield* notify("exit");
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
