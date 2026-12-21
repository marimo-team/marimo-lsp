/**
 * Serves the marimo API to clients on the same machine.
 * @module
 */
import * as Protocol from "@marimo-team/host-protocol/Host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Data, Effect, FileSystem, Layer, Option, Path, Redacted } from "effect";
import { Mac, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { NetAddress } from "effect/net";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Http from "./Http.ts";
import * as Id from "./Id.ts";

class DiscoveryError extends Data.TaggedError("Host.DiscoveryError")<{
  readonly message: string;
}> {}

const isLoopback = (address: string) => address === "127.0.0.1" || address === "::1";

function layerHostToken(token: string) {
  const encoder = new TextEncoder();
  const expectedToken = encoder.encode(token);
  return Layer.succeed(
    Protocol.HostToken,
    Protocol.HostToken.of({
      hostToken: (next, { credential }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!Option.exists(request.peerAddress, isLoopback))
            return yield* new Problems.ForbiddenProblem();
          if (!Mac.timingSafeEqual(expectedToken, encoder.encode(Redacted.value(credential)))) {
            return yield* new Problems.UnauthorizedProblem();
          }
          return yield* next;
        }),
    }),
  );
}

// Clients compare this timestamp with ps to detect a reused process ID.
const readProcessIdentity = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pid = process.pid;
  const startTime = yield* spawner.string(
    ChildProcess.make("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC" },
    }),
  );
  const startedAt = Date.parse(startTime.trim() + " UTC");
  if (!Number.isFinite(startedAt))
    return yield* new DiscoveryError({ message: "Cannot determine the host process start time." });
  return { pid, started_at: Schemas.Timestamp.make(new Date(startedAt).toISOString()) };
});

const publishRecord = Effect.fn("Host.publishRecord")(function* (
  stateDir: string | undefined,
  record: typeof Schemas.HostRecord.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = process.env.HOME;
  const stateHome = process.env.XDG_STATE_HOME?.trim();
  if (!stateDir && !stateHome && !home)
    return yield* new DiscoveryError({ message: "Cannot locate the marimo state directory." });
  const marimoStateDir =
    stateDir ?? path.join(stateHome || path.join(home ?? "", ".local", "state"), "marimo");
  const directory = path.join(marimoStateDir, "hosts-v1");
  yield* fs.makeDirectory(directory, { mode: 0o700, recursive: true });
  const info = yield* fs.lstat(directory);
  if (
    info.type !== "Directory" ||
    (info.mode & 0o077) !== 0 ||
    !Option.contains(info.uid, process.getuid?.())
  ) {
    return yield* new DiscoveryError({
      message: "The marimo discovery directory must be private and owned by the current user.",
    });
  }
  const id = yield* Id.make("host");
  const temporaryPath = path.join(directory, id + ".tmp");
  const recordPath = path.join(directory, id + ".json");
  const remove = (file: string) => fs.remove(file, { force: true }).pipe(Effect.orDie);
  // Discovery only scans .json files. Rename after the entire record has been written.
  return yield* Effect.acquireRelease(
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(temporaryPath, { mode: 0o600, flag: "wx" });
        yield* Effect.addFinalizer(() => remove(temporaryPath));
        yield* file.writeAll(new TextEncoder().encode(JSON.stringify(record)));
        yield* fs.rename(temporaryPath, recordPath);
      }),
    ),
    () => remove(recordPath),
  );
});

/**
 * Serves the host on a loopback address and advertises it to local clients.
 *
 * Supply a server bound to `127.0.0.1` or `::1` on macOS or Linux. Once the
 * routes are ready, the host writes its URL, process identity and bearer token
 * to a private file under `hosts-v1`. Closing the layer removes the file.
 * Use `Host.routes` directly to supply your own authentication and discovery.
 *
 * @example
 * Serve notebooks without compute on an available port until interrupted.
 *
 * ```ts
 * import * as NodeHttp from "node:http";
 * import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import * as Host from "@marimo-team/host";
 * import { Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 *
 * const server = Host.serveLocal({ name: "Reports" }).pipe(
 *   Layer.provide(Host.layer),
 *   Layer.provide([
 *     Host.Runtimes.layerUnavailable,
 *     NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
 *     SqliteClient.layer({ filename: ":memory:" }),
 *     Digest.layerWebCrypto,
 *     SecureRandom.layerWebCrypto,
 *   ]),
 * );
 *
 * NodeRuntime.runMain(Layer.launch(server));
 * ```
 */
export const serveLocal = (options: {
  /** Name displayed by clients when choosing a host. */
  readonly name: string;
  /** Directory containing hosts-v1. Defaults to $XDG_STATE_HOME/marimo or ~/.local/state/marimo. */
  readonly stateDir?: string;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      const address = server.address;
      if (!NetAddress.isInetAddress(address) || !isLoopback(NetAddress.formatIp(address.address))) {
        return yield* new DiscoveryError({
          message: "Local hosts must listen on 127.0.0.1 or ::1.",
        });
      }
      if (typeof process === "undefined" || !["darwin", "linux"].includes(process.platform)) {
        return yield* new DiscoveryError({ message: "Local discovery requires macOS or Linux." });
      }
      const random = yield* SecureRandom.SecureRandom;
      const token = Hex.encode(yield* random.randomBytes(32));
      const record = Schemas.HostRecord.make({
        version: 1,
        process: yield* readProcessIdentity,
        name: options.name,
        url: HttpServer.formatAddress(address) + Http.prefix,
        token,
      });
      const serverLayer = HttpRouter.serve(Http.routes, { disableListenLog: true }).pipe(
        Layer.provide(layerHostToken(token)),
      );
      // Start listening before publishing the URL. Shutdown removes the record first.
      return Layer.effectDiscard(publishRecord(options.stateDir, record)).pipe(
        Layer.provide(serverLayer),
      );
    }),
  );
