/**
 * Runs one language server session for the current VS Code workspace.
 * @module
 */
import {
  type Cause,
  Context,
  Data,
  Effect,
  Layer,
  type PlatformError,
  Schedule,
} from "effect";
import type { ChildProcess } from "effect/process";

import * as VsCode from "../../platform/VsCode.ts";
import type * as Lsp from "../Lsp.ts";
import * as Connection from "./Connection.ts";
import * as Documents from "./Documents.ts";
import * as CodeActions from "./features/CodeActions.ts";
import * as Diagnostics from "./features/Diagnostics.ts";
import * as DocumentFeatures from "./features/DocumentFeatures.ts";
import * as Formatting from "./features/Formatting.ts";
import * as Protocol from "./Protocol.ts";
import * as Configuration from "./workspace/Configuration.ts";
import * as WatchedFiles from "./workspace/WatchedFiles.ts";

/** Describes how to launch the server and supply its settings. */
export interface Options {
  /** Starts a language server that speaks LSP over standard input and output. */
  readonly command: ChildProcess.Command;
  /** Supplies a project root when VS Code has no workspace folders. */
  readonly fallbackWorkspace?: Lsp.WorkspaceFolder;
  /** Server-specific settings passed through to `initialize`. */
  readonly initializationOptions?: unknown;
  /**
   * Resolves one section and scope from a `workspace/configuration` request.
   *
   * Return `undefined` for unknown sections. Omit this callback to leave
   * configuration requests disabled for this server.
   */
  readonly resolveConfiguration?: (
    item: Lsp.ConfigurationItem,
  ) => Effect.Effect<unknown>;
}

/** The process could not start or the server failed to initialize. */
export class StartError extends Data.TaggedError("LanguageServer.StartError")<{
  readonly cause:
    | PlatformError.PlatformError
    | Protocol.MessageError
    | Cause.TimeoutError;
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

const runSession = Effect.fn("LanguageServer.run")(function* (
  options: Options,
) {
  const code = yield* VsCode.Service;
  const documents = yield* Documents.Service;

  const folders = yield* code.workspace.getWorkspaceFolders;
  const workspaceFolders = folders.map((folder) => ({
    name: folder.name,
    uri: folder.uri.toString(),
  }));

  if (workspaceFolders.length === 0 && options.fallbackWorkspace) {
    workspaceFolders.push(options.fallbackWorkspace);
  }

  const connectionLayer = Connection.layer({
    initialize: {
      processId: process.pid,
      clientInfo: { name: code.env.appName },
      rootUri: workspaceFolders[0]?.uri ?? null,
      workspaceFolders,
      initializationOptions: options.initializationOptions,
    },
    features: [
      documents,
      Diagnostics,
      Formatting,
      CodeActions,
      DocumentFeatures,
      WatchedFiles,
      ...(options.resolveConfiguration ? [Configuration] : []),
    ],
  }).pipe(
    Layer.provide([
      WatchedFiles.layer,
      options.resolveConfiguration
        ? Configuration.layer(options.resolveConfiguration)
        : Layer.empty,
    ]),
    Layer.provide(Protocol.layer(options.command)),
  );

  const context = yield* Layer.build(connectionLayer).pipe(
    Effect.mapError((cause) => new StartError({ cause })),
  );
  const connection = Context.get(context, Connection.Service);

  // The server can publish diagnostics as soon as we open a document.
  const diagnostics = yield* Diagnostics.subscribe(connection);
  const session = yield* documents.synchronize(connection, workspaceFolders);

  yield* diagnostics.register(session);
  yield* DocumentFeatures.register(connection, session);
  yield* Formatting.register(connection, session);
  yield* CodeActions.register(connection, session, diagnostics.forRange);

  return yield* Effect.andThen(
    connection.closed,
    Effect.failSync(() => new DisconnectedError()),
  );
}, Effect.scoped);

/**
 * Runs a language server and registers its editor features until interrupted.
 *
 * Retry unexpected disconnects up to three times, releasing the previous
 * session before each attempt. Startup errors fail immediately.
 */
export const run = (options: Options) =>
  runSession(options).pipe(
    Effect.retry({
      while: (error) => error instanceof DisconnectedError,
      schedule: Schedule.exponential("1 second"),
      times: 3,
    }),
  );
