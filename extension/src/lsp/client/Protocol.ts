/**
 * Exchanges LSP messages over a language server's standard input and output.
 * @module
 *
 * Use `Protocol.Service` to handle requests during initialization. Editor
 * features use `Connection.Service` once the server has advertised its capabilities.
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
import * as Framing from "./Protocol/Framing.ts";

/**
 * Identifies the method that failed and why.
 *
 * Check `code` for cancellation, a disconnect, or a read or write failure.
 * When the server returns an error, `cause` preserves its message and data.
 */
export class MessageError extends Data.TaggedError("Protocol.MessageError")<{
  readonly method: string;
  readonly cause: Framing.ResponseError;
}> {
  get code() {
    return this.cause.code;
  }

  override get message() {
    if (this.code === Lsp.ErrorCodes.PendingResponseRejected) {
      return `The server disconnected before ${this.method} completed.`;
    }
    return `${this.method} failed. ${this.cause.message}`;
  }
}

type RequestHandler<M extends keyof Lsp.Requests, R> = (
  params: Lsp.Requests[M]["params"],
) => Effect.Effect<
  Lsp.Requests[M]["result"],
  Framing.ResponseError & { data?: Lsp.Requests[M]["errorData"] },
  R
>;

/** Sends and receives messages for one language server process. */
export interface Interface {
  /**
   * Sends a request and waits for its matching response.
   *
   * The method determines the parameter and result types. Interrupting the
   * caller stops the wait and sends `$/cancelRequest` to the server.
   */
  readonly request: <M extends keyof Lsp.Requests>(
    method: M,
    params: Lsp.Requests[M]["params"],
  ) => Effect.Effect<Lsp.Requests[M]["result"], MessageError>;

  /**
   * Waits for the server's input stream to accept the notification.
   *
   * Notifications have no reply. If the write stalls for ten seconds, the
   * connection closes so the client cannot keep sending edits out of sync.
   */
  readonly notify: <M extends keyof Lsp.Notifications>(
    method: M,
    params: Lsp.Notifications[M],
  ) => Effect.Effect<void, MessageError>;

  /**
   * Starts buffering notifications as soon as the subscription is acquired.
   *
   * Subscribe once per method, before sending anything that can trigger a
   * notification. The stream ends on disconnect. Closing the caller's scope
   * removes the listener.
   */
  readonly subscribe: <M extends keyof Lsp.Notifications>(
    method: M,
  ) => Effect.Effect<Stream.Stream<Lsp.Notifications[M]>, never, Scope.Scope>;

  /** Completes when the server disconnects or the connection is disposed. */
  readonly closed: Effect.Effect<void>;

  /**
   * Handles requests from the server for the lifetime of the caller's scope.
   *
   * Register one handler per method. Fail with `{ code, message, data? }` to
   * return an LSP error. The server can cancel an individual call. Closing the
   * scope removes the handler and interrupts all its pending calls.
   */
  readonly onRequest: <M extends keyof Lsp.Requests, R>(
    method: M,
    handle: RequestHandler<M, R>,
  ) => Effect.Effect<void, never, Scope.Scope | R>;

  /** Sends `shutdown` then `exit` when an initialized connection is released. */
  readonly shutdown: Effect.Effect<void>;
}

/** Shares the transport with handlers that must be ready before initialization. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Protocol",
) {}

// Framing validates the envelope. LSP supplies only TypeScript types for each
// payload, so we trust the server after matching the method or request ID.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
function castPayloadUnsafe<A>(value: unknown): A {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as A;
}

function makeWriteError(method: string, message: string) {
  return new MessageError({
    method,
    cause: { code: Lsp.ErrorCodes.MessageWriteError, message },
  });
}

function encodeCall(method: string, params: unknown, id?: number) {
  return Effect.try({
    try: () => Framing.encodeSync({ method, params, id }),
    catch: (cause) => makeWriteError(method, String(cause)),
  });
}

/**
 * Starts a server process and listens for messages until it exits or the scope closes.
 *
 * Provide this layer to `Connection.layer` to perform the initialization handshake.
 */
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

      const closedLatch = yield* Latch.make();
      const closed = closedLatch.await;
      const outgoing = yield* Queue.unbounded<Uint8Array | Latch.Latch>();
      const pendingResponses = new Map<
        Framing.Response["id"],
        Deferred.Deferred<Framing.Response>
      >();
      const incomingRequests = yield* FiberMap.make<string | number>();
      const requestHandlers = new Map<
        string,
        (id: string | number, params: unknown) => void
      >();
      const subscriptions = new Map<string, (params: unknown) => void>();
      let lastRequestId = 0;

      // If the handler returns a value JSON cannot represent, send an error
      // so the server can stop waiting for a response.
      const sendResponse = (message: Omit<Framing.Response, "jsonrpc">) => {
        let bytes;
        try {
          bytes = Framing.encodeSync(message);
        } catch {
          bytes = Framing.encodeSync({
            id: message.id,
            error: {
              code: Lsp.ErrorCodes.InternalError,
              message: "Could not encode response",
            },
          });
        }
        return Queue.offer(outgoing, bytes);
      };

      const dispatch = Effect.fnUntraced(function* (
        message: Framing.IncomingMessage,
      ) {
        if (message.method === undefined) {
          const response = pendingResponses.get(message.id);
          if (response) yield* Deferred.succeed(response, message);
        } else if (message.id !== undefined) {
          const { id, method, params } = message;
          const handler = requestHandlers.get(method);
          if (!handler) {
            yield* sendResponse({
              id,
              error: { code: Lsp.ErrorCodes.MethodNotFound, message: method },
            });
          } else if (!Predicate.isObject(params)) {
            yield* sendResponse({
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
          if (!Framing.isCancelParams(message.params)) return;
          yield* FiberMap.remove(incomingRequests, message.params.id).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
        } else {
          subscriptions.get(message.method)?.(message.params);
        }
      });

      // Each notification puts a latch just after its frame in the queue.
      // The sink asks for the next frame only after accepting the previous write.
      const takeFrame = Effect.gen(function* () {
        while (true) {
          const item = yield* Queue.take(outgoing);
          if (item instanceof Uint8Array) return item;
          yield* item.open;
        }
      });
      const writeFrames = Stream.fromEffectRepeat(takeFrame).pipe(
        Stream.run(child.stdin),
        // A server can close stdin while its final replies are still in stdout.
        // Give the reader up to two seconds to deliver them before disconnecting.
        Effect.tapError(() => Effect.sleep("2 seconds")),
      );
      const readMessages = child.stdout.pipe(
        Framing.decode,
        Stream.runForEach(dispatch),
      );
      yield* Effect.raceAllFirst([readMessages, writeFrames, closed]).pipe(
        Effect.ensuring(Queue.shutdown(outgoing)),
        Effect.ensuring(closedLatch.open),
        Effect.ensuring(FiberMap.clear(incomingRequests)),
        Effect.ignore({ log: true }),
        Effect.forkScoped({ startImmediately: true }),
      );

      const disconnectedError = {
        code: Lsp.ErrorCodes.PendingResponseRejected,
        message: "Disconnected",
      };
      const awaitWhileConnected = <A>(
        method: string,
        effect: Effect.Effect<A>,
      ) =>
        Effect.raceFirst(
          effect,
          Effect.flatMap(
            closed,
            () => new MessageError({ method, cause: disconnectedError }),
          ),
        );

      const request = Effect.fn("Protocol.request")(function* <
        M extends keyof Lsp.Requests,
      >(method: M | "shutdown", params?: unknown) {
        const id = ++lastRequestId;
        const response = yield* Deferred.make<Framing.Response>();
        const frame = yield* encodeCall(method, params, id);
        pendingResponses.set(id, response);
        const { error, result } = yield* Queue.offer(outgoing, frame).pipe(
          Effect.andThen(awaitWhileConnected(method, Deferred.await(response))),
          Effect.onInterrupt(() =>
            Queue.offer(
              outgoing,
              Framing.encodeSync({ method: "$/cancelRequest", params: { id } }),
            ),
          ),
          Effect.ensuring(Effect.sync(() => pendingResponses.delete(id))),
        );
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
        return castPayloadUnsafe<Lsp.Requests[M]["result"]>(result);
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
        yield* awaitWhileConnected(method, written.await).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.andThen(
                closedLatch.open,
                makeWriteError(
                  method,
                  "Timed out writing to the language server",
                ),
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
        subscriptions.set(method, (params) =>
          Queue.offerUnsafe(
            queue,
            castPayloadUnsafe<Lsp.Notifications[M]>(params),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => subscriptions.delete(method)),
        );
        return Stream.fromQueue(queue).pipe(Stream.interruptWhen(closed));
      });

      const onRequest = Effect.fn("Protocol.onRequest")(function* <
        M extends keyof Lsp.Requests,
        R,
      >(method: M, handle: RequestHandler<M, R>) {
        // The set ties each call to the handler's scope. The map lets the
        // server cancel one call by ID without interrupting the others.
        const runHandler = yield* FiberSet.makeRuntime<R>();
        requestHandlers.set(method, (id, params) => {
          const reply = Effect.suspend(() =>
            handle(castPayloadUnsafe<Lsp.Requests[M]["params"]>(params)),
          ).pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit))
                return sendResponse({ id, result: exit.value ?? null });
              const failure = Option.getOrUndefined(
                Cause.findErrorOption(exit.cause),
              );
              if (failure) {
                const { code, message, data } = failure;
                return sendResponse({ id, error: { code, message, data } });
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
              return sendResponse({ id, error });
            }),
          );
          FiberMap.setUnsafe(incomingRequests, id, runHandler(reply));
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => requestHandlers.delete(method)),
        );
      });

      // Give the server time to exit normally before the process finalizer runs.
      const shutdown = Effect.gen(function* () {
        if (closedLatch.isOpen()) return;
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
