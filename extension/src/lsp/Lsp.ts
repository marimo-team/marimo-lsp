/**
 * Maps LSP method names to their types without loading the JSON-RPC runtime.
 * @module
 */
import type * as Protocol from "vscode-languageserver-protocol";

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

type Descriptor<T> = Extract<
  (typeof Protocol)[keyof typeof Protocol],
  { method: string; type: T }
>;

type Request = Descriptor<Protocol.RequestType<unknown, unknown, unknown>>;
type Notification = Descriptor<Protocol.NotificationType<unknown>>;

export type Requests = {
  [D in Request as D["method"]]: D["type"] extends Protocol.RequestType<
    infer P,
    infer A,
    infer E
  >
    ? { params: P; result: A; error: E }
    : never;
};

export type Notifications = {
  [
    D in Notification as D["method"]
  ]: D["type"] extends Protocol.NotificationType<infer P> ? P : never;
};

export const ErrorCodes = {
  MessageWriteError: -32099,
  MessageReadError: -32098,
  InvalidParams: -32602,
  PendingResponseRejected: -32097,
  MethodNotFound: -32601,
  InternalError: -32603,
  RequestCancelled: -32800,
} satisfies Partial<typeof Protocol.ErrorCodes & typeof Protocol.LSPErrorCodes>;

export const FileChangeType = {
  Created: 1,
  Changed: 2,
  Deleted: 3,
} satisfies typeof Protocol.FileChangeType;
export const WatchKind = {
  Create: 1,
  Change: 2,
  Delete: 4,
} satisfies typeof Protocol.WatchKind;
