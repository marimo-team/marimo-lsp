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

      const send = (message: Framing.Outgoing) =>
        Queue.offer(outgoing, Framing.encode(message));

      const receive = Effect.fnUntraced(function* (message: Framing.Message) {
        if (!("method" in message)) {
          const response = pending.get(message.id);
          if (response) yield* Deferred.succeed(response, message);
        } else if (message.id !== undefined) {
          const { id, method, params } = message;
          const handler = handlers.get(method);
          if (handler) handler(id, params);
          else
            yield* send({
              id,
              error: { code: Lsp.ErrorCodes.MethodNotFound, message: method },
            });
        } else if (message.method === "$/cancelRequest") {
          const { id } = payload<{ id: string | number }>(message.params);
          yield* FiberMap.remove(running, id).pipe(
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
      );
      yield* child.stdout.pipe(
        Framing.decode,
        Stream.runForEach(receive),
        Effect.raceFirst(write),
        Effect.ensuring(Queue.shutdown(outgoing)),
        Effect.ensuring(disconnected.open),
        Effect.ensuring(FiberMap.clear(running)),
        Effect.ignore({ log: true }),
        Effect.forkScoped,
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
        const writeRequest = send({ method, id, params });
        pending.set(id, response);
        const { error, result } = yield* writeRequest.pipe(
          Effect.andThen(wait(method, Deferred.await(response))),
          Effect.onInterrupt(() =>
            send({ method: "$/cancelRequest", params: { id } }),
          ),
          Effect.ensuring(Effect.sync(() => pending.delete(id))),
        );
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
          Framing.encode({ method, params }),
          written,
        ]);
        yield* wait(method, written.await);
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
                return send({ id, result: exit.value ?? null });
              const failure = Option.getOrUndefined(
                Cause.findErrorOption(exit.cause),
              );
              if (failure) {
                const { code, message, data } = failure;
                return send({ id, error: { code, message, data } });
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
              return send({ id, error });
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
