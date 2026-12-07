/**
 * Serves the window's host on loopback and publishes its host record.
 *
 * The record is how marimo clients on this machine find the host: marimo's
 * own `discover_hosts`, marimo.nvim's picker, and anything else that reads
 * `<marimo-state-dir>/hosts-v1/`. It carries the URL and the bearer token,
 * so only its user can read it, and it is removed when the window closes.
 * The directory is the one marimo's `marimo_state_dir` names:
 * `$XDG_STATE_HOME/marimo` or `~/.local/state/marimo` on POSIX, and
 * `~/.marimo` on Windows.
 *
 * The record names this process by its pid and start time. Clients that
 * check them compare the start time with the process's own to within a
 * second, so it is the time Node started, not the time the record was
 * written.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Schema,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";

import * as Http from "./Http.ts";

export interface Interface {
  /** Where the host's API is, as its record gives it. */
  readonly url: string;
  readonly token: Redacted.Redacted;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/HostServer",
) {}

const encodeRecord = Schema.encodeEffect(
  Schema.toCodecJson(Schemas.HostRecord),
);

/** marimo's state directory, as `marimo._utils.xdg.marimo_state_dir`. */
const stateDirectory = () => {
  if (process.platform === "win32") {
    return NodePath.join(NodeOs.homedir(), ".marimo");
  }
  const state = process.env.XDG_STATE_HOME?.trim();
  return NodePath.join(
    state ? state : NodePath.join(NodeOs.homedir(), ".local", "state"),
    "marimo",
  );
};

/** Writes the host's record, and removes it when the scope closes. */
const publish = Effect.fn("HostServer.publish")(function* (
  url: string,
  token: Redacted.Redacted,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = NodePath.join(stateDirectory(), "hosts-v1");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  yield* fs.chmod(directory, 0o700);
  const record = yield* encodeRecord({
    version: 1,
    process: {
      pid: process.pid,
      started_at: Schemas.Timestamp.make(
        DateTime.formatIso(DateTime.makeUnsafe(performance.timeOrigin)),
      ),
    },
    name: "VS Code",
    url,
    token: Redacted.value(token),
  });
  const file = NodePath.join(directory, `${NodeCrypto.randomUUID()}.json`);
  // Written beside the record and renamed, so no client reads half of one.
  yield* fs.writeFileString(`${file}.tmp`, JSON.stringify(record), {
    mode: 0o600,
  });
  yield* Effect.acquireRelease(fs.rename(`${file}.tmp`, file), () =>
    Effect.ignore(fs.remove(file)),
  );
  yield* Effect.logInfo("Published the host record").pipe(
    Effect.annotateLogs({ file, url }),
  );
});

const served = (token: Redacted.Redacted) =>
  Layer.mergeAll(
    HttpRouter.serve(Http.layer(token), { disableListenLog: true }),
    Layer.effect(
      Service,
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer;
        const url = HttpServer.formatAddress(server.address);
        yield* publish(url, token).pipe(Effect.orDie);
        return Service.of({ url, token });
      }),
    ),
  );

/**
 * Listens on loopback at a free port. An event stream stays open until its
 * reader leaves, so a closing window gives open connections a second.
 */
export const layer = Layer.unwrap(
  Effect.sync(() =>
    served(Redacted.make(NodeCrypto.randomBytes(32).toString("hex"))),
  ),
).pipe(
  Layer.provide(
    NodeHttpServer.layer(NodeHttp.createServer, {
      port: 0,
      host: "127.0.0.1",
      gracefulShutdownTimeout: "1 second",
    }),
  ),
);
