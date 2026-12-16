/**
 * Defines the LSP methods, types, and constants shared by the client and its features.
 * @module
 */
import type * as Protocol from "vscode-languageserver-protocol";

// Keep the protocol import type-only. Its runtime also loads a JSON-RPC client.
export type * from "vscode-languageserver-protocol";
export {
  CodeActionKind,
  DiagnosticSeverity,
  DiagnosticTag,
  DocumentHighlightKind,
  Location,
  MarkupKind,
  Range,
  SemanticTokenModifiers,
  SemanticTokenTypes,
} from "vscode-languageserver-types";

// Each method has a namespace such as HoverRequest with a literal `method`
// and a `type` that describes the parameters and response.
type MethodDescriptor<T> = Extract<
  (typeof Protocol)[keyof typeof Protocol],
  { method: string; type: T }
>;

type Request = MethodDescriptor<
  Protocol.RequestType<unknown, unknown, unknown>
>;
type Notification = MethodDescriptor<Protocol.NotificationType<unknown>>;

/** Maps each request method to its parameters, result, and optional error data. */
export type Requests = {
  [D in Request as D["method"]]: D["type"] extends Protocol.RequestType<
    infer Params,
    infer Result,
    infer ErrorData
  >
    ? { params: Params; result: Result; errorData: ErrorData }
    : never;
};

/** Maps each notification method to its parameters. */
export type Notifications = {
  [
    D in Notification as D["method"]
  ]: D["type"] extends Protocol.NotificationType<infer Params> ? Params : never;
};

/** Error codes that the client produces locally or handles in server responses. */
export const ErrorCodes = {
  MessageWriteError: -32099,
  MessageReadError: -32098,
  PendingResponseRejected: -32097,
  InvalidParams: -32602,
  MethodNotFound: -32601,
  InternalError: -32603,
  RequestCancelled: -32800,
} satisfies Partial<typeof Protocol.ErrorCodes & typeof Protocol.LSPErrorCodes>;

/** Identifies a single file change reported to the server. */
export const FileChangeType = {
  Created: 1,
  Changed: 2,
  Deleted: 3,
} satisfies typeof Protocol.FileChangeType;

/** Bit flags the server combines to select which file changes to watch. */
export const WatchKind = {
  Create: 1,
  Change: 2,
  Delete: 4,
} satisfies typeof Protocol.WatchKind;
