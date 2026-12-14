/**
 * Coordinates document updates and requests on one language server connection.
 * @module
 */
import {
  Context,
  type Effect,
  type Option,
  type Scope,
  type Stream,
} from "effect";
import type * as vscode from "vscode";
import type * as Lsp from "vscode-languageserver-protocol";

import type * as Connection from "./Connection.ts";

/**
 * Translates locations and text for one synchronized notebook revision.
 *
 * Keep the map used to send a request until its response arrives. A later
 * revision can use different cell URIs, name tags, or column offsets.
 */
export interface SourceMap {
  /** Checks whether the editor can still use results for this revision. */
  readonly isCurrent: () => boolean;

  /** Maps a range, or the whole document if no range is given. */
  readonly toServer: (
    document: vscode.TextDocument,
    range?: vscode.Range,
  ) => Lsp.Location;

  /** Restores the original names in displayed text and in edits to any file. */
  readonly toEditorText: (text: string) => string;

  /** Excludes other cells' locals using the server URI and untranslated label. */
  readonly isCompletionVisible: (uri: string, label: string) => boolean;

  /** Maps a range in the cell already identified by a request or notification. */
  readonly toEditorRange: (uri: string, range: Lsp.Range) => vscode.Range;

  /** Maps cell and file locations, returning `Option.none()` for unknown cells. */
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
   * Emits after the session sends an edit and updates its source map.
   *
   * Use this stream to refresh results in dependent cells. A single signal
   * can cover several edits. Opening or closing a notebook emits nothing.
   */
  readonly changes: Stream.Stream<void>;

  /** Resolves a notification only if its document and revision are still current. */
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
   *
   * Each connection gets its own synchronization state, including after a restart.
   */
  readonly synchronize: (
    connection: Connection.Interface,
    workspaceFolders: readonly Lsp.WorkspaceFolder[],
  ) => Effect.Effect<Session, never, Scope.Scope>;
}

/** Supplies the document representation used during initialization and synchronization. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/lsp/Documents",
) {}
