/**
 * Runs one language server session for the current VS Code workspace.
 * @module
 */
import { Context, Data, Effect, Layer, type PlatformError } from "effect";
import type { ChildProcess } from "effect/process";

import * as VsCode from "../../platform/VsCode.ts";
import * as Connection from "./Connection.ts";
import * as Documents from "./Documents.ts";
import * as Protocol from "./Protocol.ts";

/** Describes how to launch the server and configure its initialization request. */
export interface Options {
  /** Starts a language server that speaks LSP over standard input and output. */
  readonly command: ChildProcess.Command;
  /** Server-specific settings passed through to `initialize`. */
  readonly initializationOptions?: unknown;
}

/** The process could not start or the server failed to initialize. */
export class StartError extends Data.TaggedError("LanguageServer.StartError")<{
  readonly cause: PlatformError.PlatformError | Protocol.MessageError;
}> {
  override get message() {
    return `Could not start the language server. ${this.cause.message}`;
  }
}

/** An initialized server closed its connection without the caller stopping it. */
export class DisconnectedError extends Data.TaggedError(
  "LanguageServer.DisconnectedError",
) {
  override readonly message = "The language server disconnected unexpectedly.";
}

/**
 * Runs until interrupted or the server disconnects.
 *
 * Each attempt owns the process, connection, and document watchers. Interrupting
 * the effect closes open documents before asking the server to shut down.
 * An unexpected disconnect fails the effect so the caller can decide whether
 * to restart the server.
 */
export const run = Effect.fn("LanguageServer.run")(function* (
  options: Options,
) {
  const code = yield* VsCode.Service;
  const documents = yield* Documents.Service;
  const folders = yield* code.workspace.getWorkspaceFolders;
  const workspaceFolders = folders.map((folder) => ({
    name: folder.name,
    uri: folder.uri.toString(),
  }));

  const connectionLayer = Connection.layer({
    initialize: {
      processId: process.pid,
      clientInfo: { name: code.env.appName },
      rootUri: workspaceFolders[0]?.uri ?? null,
      workspaceFolders,
      initializationOptions: options.initializationOptions,
    },
    features: [documents],
  }).pipe(Layer.provide(Protocol.layer(options.command)));

  const services = yield* Layer.build(connectionLayer).pipe(
    Effect.mapError((cause) => new StartError({ cause })),
  );
  const connection = Context.get(services, Connection.Service);
  yield* documents.synchronize(connection);
  yield* connection.closed;
  return yield* new DisconnectedError();
}, Effect.scoped);
