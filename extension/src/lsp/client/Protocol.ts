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
  Function,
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

/** Converts a handler failure, cancellation, or defect into the error sent to the server. */
function toResponseError(
  cause: Cause.Cause<Framing.ResponseError>,
): Framing.ResponseError {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (error) {
    return { code: error.code, message: error.message, data: error.data };
  }
  if (Cause.hasInterruptsOnly(cause)) {
    return {
      code: Lsp.ErrorCodes.RequestCancelled,
      message: "Request cancelled",
    };
  }
  return {
    code: Lsp.ErrorCodes.InternalError,
    message: "Request handler failed",
  };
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
      const outgoing = yield* Queue.unbounded<{
        readonly bytes: Uint8Array;
        /** Only notifications wait for the write. Requests wait for a reply. */
        readonly written?: Latch.Latch;
      }>();

      // Both peers assign request IDs, so the same ID can be in use in both directions.
      let lastRequestId = 0;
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

      // If the handler returns a value JSON cannot represent, send an error
      // so the server can stop waiting for a response.
      const sendResponse = (message: Framing.OutgoingResponse) => {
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
        return Queue.offer(outgoing, { bytes });
      };

      // Framing checks the envelope. LSP supplies only TypeScript types for
      // payloads, so we cast them after matching the method or request ID.
      const dispatch = Effect.fnUntraced(function* (
        message: Framing.IncomingMessage,
      ) {
        if (message.method === undefined) {
          // A response can arrive after the caller has cancelled its request.
          const pending = pendingResponses.get(message.id);
          if (pending) yield* Deferred.succeed(pending, message);
          return;
        }

        if (message.id === undefined) {
          if (message.method !== "$/cancelRequest") {
            subscriptions.get(message.method)?.(message.params);
          } else if (Framing.isCancelParams(message.params)) {
            // Keep reading messages while the cancelled handler runs its finalizers.
            yield* FiberMap.remove(incomingRequests, message.params.id).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
          }
          return;
        }

        const handler = requestHandlers.get(message.method);
        if (!handler) {
          yield* sendResponse({
            id: message.id,
            error: {
              code: Lsp.ErrorCodes.MethodNotFound,
              message: message.method,
            },
          });
        } else if (!Predicate.isObject(message.params)) {
          yield* sendResponse({
            id: message.id,
            error: {
              code: Lsp.ErrorCodes.InvalidParams,
              message: `Expected named parameters for ${message.method}`,
            },
          });
        } else {
          handler(message.id, message.params);
        }
      });

      // Stdin asks for the next frame only after accepting the previous one.
      // Wake its sender before waiting for more work, even if the queue is empty.
      const takeFrame = Effect.fnUntraced(function* (
        previousWrite: Latch.Latch | undefined,
      ) {
        if (previousWrite) yield* previousWrite.open;
        const frame = yield* Queue.take(outgoing);
        return [frame.bytes, frame.written] as const;
      });

      const readMessages = child.stdout.pipe(
        Framing.decode,
        Stream.runForEach(dispatch),
      );
      const writeFrames = Stream.unfold(undefined, takeFrame).pipe(
        Stream.run(child.stdin),
        // A server can close stdin while its final replies are still in stdout.
        // Give the reader up to two seconds to deliver them before disconnecting.
        Effect.tapError(() => Effect.sleep("2 seconds")),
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
        message: "The language server disconnected.",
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
        const bytes = yield* encodeCall(method, params, id);
        const pending = yield* Deferred.make<Framing.Response>();

        // Register before writing so even an immediate reply has a waiting caller.
        pendingResponses.set(id, pending);
        const response = yield* Queue.offer(outgoing, { bytes }).pipe(
          Effect.andThen(awaitWhileConnected(method, Deferred.await(pending))),
          Effect.onInterrupt(() =>
            Queue.offer(outgoing, {
              bytes: Framing.encodeSync({
                method: "$/cancelRequest",
                params: { id },
              }),
            }),
          ),
          Effect.ensuring(Effect.sync(() => pendingResponses.delete(id))),
        );

        if (response.result !== undefined && response.error === undefined) {
          return Function.cast<unknown, Lsp.Requests[M]["result"]>(
            response.result,
          );
        }
        if (
          response.result === undefined &&
          Framing.isResponseError(response.error)
        ) {
          return yield* new MessageError({ method, cause: response.error });
        }
        return yield* new MessageError({
          method,
          cause: {
            code: Lsp.ErrorCodes.MessageReadError,
            message: "Expected exactly one result or a valid error object",
          },
        });
      });

      const notify = Effect.fn("Protocol.notify")(function* (
        method: keyof Lsp.Notifications | "exit",
        params?: unknown,
      ) {
        const bytes = yield* encodeCall(method, params);
        const written = yield* Latch.make();
        yield* Queue.offer(outgoing, { bytes, written });

        // Notebook finalizers wait for their writes. A server that stops
        // reading stdin must not block teardown or leave the session out of sync.
        yield* awaitWhileConnected(method, written.await).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: Effect.fnUntraced(function* () {
              yield* closedLatch.open;
              return yield* makeWriteError(
                method,
                "Timed out writing to the language server",
              );
            }),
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
          Queue.offerUnsafe(queue, Function.cast(params)),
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
          const call = Effect.suspend(() => handle(Function.cast(params))).pipe(
            Effect.tapDefect((defect) =>
              Effect.logError(
                "Language server request handler failed",
                defect,
              ).pipe(Effect.annotateLogs({ method })),
            ),
          );
          const reply = Effect.onExit(call, (exit) => {
            if (Exit.isFailure(exit)) {
              return sendResponse({ id, error: toResponseError(exit.cause) });
            }
            // LSP expects an explicit null result for methods that return void.
            return sendResponse({ id, result: exit.value ?? null });
          });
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
