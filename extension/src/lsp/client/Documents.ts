/**
 * Coordinates document updates and requests on one language server connection.
 * @module
 */
import { Context, type Effect, type Option, type Scope } from "effect";
import type * as vscode from "vscode";
import type * as Lsp from "vscode-languageserver-protocol";

import type * as Connection from "./Connection.ts";

/** Translates locations between the editor and one synchronized server snapshot. */
export interface SourceMap {
  /** Checks whether all documents used to build this map still match the editor. */
  readonly isCurrent: () => boolean;

  /** Maps a range, or the whole document if no range is given. */
  readonly toServer: (
    document: vscode.TextDocument,
    range?: vscode.Range,
  ) => Lsp.Location;

  /** Returns `Option.none()` for locations outside this snapshot. */
  readonly toEditor: (
    uri: string,
    range: Lsp.Range,
  ) => Option.Option<vscode.Location>;
}

/** Coordinates VS Code providers with the documents sent over one connection. */
export interface Session {
  /** Use this selector to register providers for the documents this connection serves. */
  readonly selector: vscode.DocumentSelector;

  /**
   * Resolves a server notification against the last version sent.
   * Ignore reports for documents that have changed or closed.
   */
  readonly resolveDocument: (
    uri: string,
    version?: number,
  ) => Effect.Effect<
    Option.Option<{
      readonly document: vscode.TextDocument;
      readonly sourceMap: SourceMap;
    }>
  >;

  /**
   * Waits for pending document updates and returns the source map for a request.
   *
   * Each run captures the current document version. A map is available once
   * the connection has written the updates, even if the server is still
   * processing them. Use the same map for the request and its response.
   *
   * Skip the request if the result is `Option.none()`. The document changed,
   * closed, or could not be synchronized.
   */
  readonly waitForSync: (
    document: vscode.TextDocument,
  ) => Effect.Effect<Option.Option<SourceMap>>;
}

/** Describes how to represent editor documents to a language server. */
export interface Interface extends Connection.Feature {
  /**
   * Opens the current documents and follows edits until the scope closes.
   * Each connection gets its own synchronization state, including after a restart.
   */
  readonly synchronize: (
    connection: Connection.Interface,
  ) => Effect.Effect<Session, never, Scope.Scope>;
}

/** Supplies the document representation used during initialization and synchronization. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Documents",
) {}
