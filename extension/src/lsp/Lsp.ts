/**
 * Derives typed method descriptors from the LSP declarations without loading the JSON-RPC runtime.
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

type Signature<T extends { method: string; _: unknown }> = Pick<
  T,
  "method" | "_"
>;

export type RequestType<P, R, E> = Signature<Protocol.RequestType<P, R, E>>;
export type RequestType0<R, E> = Signature<Protocol.RequestType0<R, E>>;
export type NotificationType<P> = Signature<Protocol.NotificationType<P>>;

type Descriptor = Extract<
  (typeof Protocol)[keyof typeof Protocol],
  {
    method: string;
    type: { method: string; _: unknown };
  }
>;
type Methods = { [D in Descriptor as D["method"]]: D["type"] };

/** Keeps the upstream phantom parameter and result types on a method name. */
export function method<M extends keyof Methods>(
  method: M,
): Signature<Methods[M]> {
  return { method, _: undefined };
}

export const ErrorCodes = {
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
