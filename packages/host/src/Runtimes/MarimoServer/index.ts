/**
 * Routes commands and reports to the session for each runtime.
 * @module
 */
import type { Schemas } from "@marimo-team/host-protocol";
import { Effect, Layer, type Scope, Stream } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, type HttpClient } from "effect/http";

import * as Runtimes from "../Protocol.ts";
import type { Server, Unavailable } from "./Client.ts";
import * as Session from "./Session.ts";

export { Unavailable } from "./Client.ts";

type RuntimeId = typeof Schemas.RuntimeId.Type;

/**
 * Runs each notebook kernel on a private marimo server.
 *
 * The host calls `provision` when a runtime starts. Return `{ url, token }`
 * once the server can accept requests. Give it a single, disposable notebook.
 * Before each cell run, the host updates that notebook to match the submitted
 * document. Scratch code runs in the same kernel.
 *
 * If startup fails, fail the effect with `Host.Runtimes.Unavailable`.
 * The host records the message on the failed runtime.
 *
 * Register cleanup in the supplied scope. The layer closes that scope when
 * the runtime stops or fails, and when the layer itself closes. A restart
 * waits for cleanup before calling `provision` with a new runtime ID.
 *
 * @example
 * Supply an application launcher that returns `url`, `token` and a `close` effect.
 *
 * ```ts
 * import * as Host from "@marimo-team/host";
 * import { Effect, Layer } from "effect";
 *
 * const runtimes = Host.Runtimes.fromMarimoServer({
 *   provision: ({ notebook, runtime }) =>
 *     Effect.acquireRelease(
 *       launch(notebook, runtime).pipe(
 *         Effect.mapError(
 *           () => new Host.Runtimes.Unavailable({ message: "Could not start Python." }),
 *         ),
 *       ),
 *       (server) => server.close,
 *     ),
 * });
 *
 * const host = Host.layer.pipe(Layer.provide(runtimes));
 * ```
 */
export const fromMarimoServer = <R>(options: {
  /** Starts a fresh server for the given notebook and runtime ID. */
  readonly provision: (request: {
    readonly notebook: typeof Schemas.Notebook.Type;
    readonly runtime: RuntimeId;
  }) => Effect.Effect<Server, Unavailable, R | Scope.Scope>;
}) =>
  Layer.effect(
    Runtimes.Service,
    Effect.gen(function* () {
      // The session must outlive the request that starts it.
      const context = yield* Effect.context<
        R | Scope.Scope | HttpClient.HttpClient | Digest.Digest
      >();
      const sessions = new Map<RuntimeId, Session.Session>();

      const submit = Effect.fn("MarimoServer.submit")(function* (command: Runtimes.Command) {
        const runtime = command.runtime;
        if (command._tag === "Start") {
          const session = yield* Session.make(command, options.provision).pipe(
            Effect.provideContext(context),
          );
          sessions.set(runtime, session);
          return;
        }

        const session = sessions.get(runtime);
        if (session) yield* session.submit(command);
      });

      const reports = (runtime: RuntimeId) =>
        Stream.suspend(() => {
          const session = sessions.get(runtime);
          if (!session) {
            return Stream.make(Runtimes.Report.cases.Exited.make({ message: "Unknown runtime." }));
          }

          // Keep a finished session until the host reads its final report.
          return session.reports.pipe(
            Stream.mapArray((batch) => {
              const last = batch[batch.length - 1];
              if (last._tag === "Exited" || last._tag === "Stopped") {
                sessions.delete(runtime);
              }
              return batch;
            }),
          );
        });

      return Runtimes.Service.of({ submit, reports });
    }),
  ).pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto]));
