/**
 * Exchanges Language Server Protocol messages with a child process over stdio.
 * @module
 */
import { PassThrough } from "node:stream";

import { NodeStream } from "@effect/platform-node";
import {
  Context,
  Data,
  Deferred,
  Effect,
  FiberSet,
  Layer,
  Queue,
  type Scope,
  Stream,
} from "effect";
import type { ChildProcess } from "effect/process";
import * as Lsp from "vscode-languageserver-protocol/node";

import * as Scoped from "../../platform/VsCode/Scoped.ts";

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

/** Starts the server and listens for messages until the layer closes. */
export const layer = (command: ChildProcess.Command) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const child = yield* command;
      const reader = yield* NodeStream.toReadable(child.stdout);
      const writer = new PassThrough();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          reader.destroy();
          writer.destroy();
        }),
      );

      yield* NodeStream.fromReadable({ evaluate: () => writer }).pipe(
        Stream.run(child.stdin),
        Effect.ignore({ log: true }),
        Effect.forkScoped,
      );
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

      const rpc = yield* Effect.acquireRelease(
        Effect.sync(() => Lsp.createProtocolConnection(reader, writer)),
        (rpc) => Effect.sync(() => rpc.dispose()),
      );
      const disconnected = yield* Deferred.make<void>();
      const closed = Deferred.await(disconnected);

      // JSON-RPC rejects pending requests on disposal, including an unanswered initialize.
      rpc.onClose(() => rpc.dispose());
      rpc.onDispose(() => Deferred.doneUnsafe(disconnected, Effect.void));
      rpc.listen();

      const request = Effect.fn("Protocol.request")(function* <P, R, E>(
        type: Lsp.RequestType<P, R, E>,
        params: NoInfer<Lsp.RequestParam<P>>,
      ) {
        const cancellation = new Lsp.CancellationTokenSource();
        return yield* Effect.tryPromise({
          try: (signal) => {
            signal.addEventListener("abort", () => cancellation.cancel(), {
              once: true,
            });
            return rpc.sendRequest(type, params, cancellation.token);
          },
          catch: (cause) => new MessageError({ method: type.method, cause }),
        }).pipe(Effect.ensuring(Effect.sync(() => cancellation.dispose())));
      });

      const notify = Effect.fn("Protocol.notify")(function* <P>(
        type: Lsp.NotificationType<P>,
        params: NoInfer<Lsp.RequestParam<P>>,
      ) {
        yield* Effect.tryPromise({
          try: () => rpc.sendNotification(type, params),
          catch: (cause) => new MessageError({ method: type.method, cause }),
        });
      });

      const subscribe = Effect.fn("Protocol.subscribe")(function* <P>(
        type: Lsp.NotificationType<P>,
      ) {
        const queue = yield* Effect.acquireRelease(
          Queue.unbounded<P>(),
          Queue.shutdown,
        );
        yield* Scoped.acquireDisposable(() =>
          rpc.onNotification(type, (params) => {
            Queue.offerUnsafe(queue, params);
          }),
        );
        return Stream.fromQueue(queue).pipe(Stream.interruptWhen(closed));
      });

      const onRequest = Effect.fn("Protocol.onRequest")(function* <P, A, E, R>(
        type: Lsp.RequestType<P, A, E>,
        handle: (
          params: NoInfer<P>,
        ) => Effect.Effect<NoInfer<A>, Lsp.ResponseError<NoInfer<E>>, R>,
      ) {
        const run = yield* FiberSet.makeRuntimePromise<R>();
        yield* Scoped.acquireDisposable(() =>
          rpc.onRequest<P, unknown, E>(
            type,
            async (params, token): Promise<A> => {
              const controller = new AbortController();
              const cancel = () => controller.abort();
              const cancellation = token.onCancellationRequested(cancel);
              const disposal = rpc.onDispose(cancel);

              try {
                return await run(handle(params), { signal: controller.signal });
              } catch (error) {
                if (token.isCancellationRequested) {
                  throw new Lsp.ResponseError(
                    Lsp.LSPErrorCodes.RequestCancelled,
                    "Request cancelled",
                  );
                }
                throw error;
              } finally {
                cancellation.dispose();
                disposal.dispose();
              }
            },
          ),
        );
      });

      // Give the server time to exit normally before the process finalizer runs.
      const shutdown = Effect.suspend(() => {
        if (Deferred.isDoneUnsafe(disconnected)) {
          return Effect.void;
        }
        return Effect.tryPromise(async () => {
          await rpc.sendRequest(Lsp.ShutdownRequest.type);
          await rpc.sendNotification(Lsp.ExitNotification.type);
        }).pipe(
          Effect.andThen(child.exitStatus),
          Effect.interruptible,
          Effect.timeout("2 seconds"),
          Effect.ignore({ log: true }),
        );
      });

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
