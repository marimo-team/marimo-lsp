/**
 * Publishes language server diagnostics on the corresponding VS Code documents.
 * @module
 */
import { Effect, Option, Stream } from "effect";
import type * as vscode from "vscode";
import * as Lsp from "vscode-languageserver-protocol";

import * as VsCode from "../../../platform/VsCode.ts";
import type * as Connection from "../Connection.ts";
import type * as Documents from "../Documents.ts";

/** Advertises the diagnostic fields we can display in VS Code. */
export function onBuildClientCapabilities(draft: Lsp.ClientCapabilities): void {
  draft.textDocument ??= {};
  draft.textDocument.publishDiagnostics = {
    versionSupport: true,
    dataSupport: true,
    codeDescriptionSupport: true,
    tagSupport: {
      valueSet: [Lsp.DiagnosticTag.Unnecessary, Lsp.DiagnosticTag.Deprecated],
    },
  };
}

/**
 * Buffers incoming diagnostics until the document session is ready.
 *
 * Subscribe before starting document synchronization. Then call
 * `register(session)` in the same scope to start publishing reports.
 */
export const subscribe = Effect.fn("Diagnostics.subscribe")(function* (
  connection: Connection.Interface,
) {
  const code = yield* VsCode.Service;
  const reports = yield* connection.subscribe(
    Lsp.PublishDiagnosticsNotification.type,
  );
  const collection = yield* code.languages.createDiagnosticCollection(
    connection.serverInfo?.name,
  );

  // VS Code returns our diagnostic objects in code action requests. Keep the
  // original reports so the server gets its private fix data back unchanged.
  const originals = new WeakMap<
    vscode.Diagnostic,
    {
      readonly isCurrent: () => boolean;
      readonly diagnostic: Lsp.Diagnostic;
    }
  >();

  /** A change in another cell can invalidate a fix in an unchanged cell. */
  const toServer = (diagnostics: readonly vscode.Diagnostic[]) =>
    diagnostics.flatMap((diagnostic) => {
      const original = originals.get(diagnostic);
      return original?.isCurrent() ? [original.diagnostic] : [];
    });

  /** Publishes buffered and subsequent reports until the scope closes. */
  const register = Effect.fn("Diagnostics.register")(function* (
    session: Documents.Session,
  ) {
    const publish = Stream.runForEach(
      reports,
      Effect.fnUntraced(function* (report) {
        const target = yield* session.resolveDocument(
          report.uri,
          report.version,
        );

        if (Option.isNone(target)) {
          return;
        }

        const diagnostics: vscode.Diagnostic[] = [];
        for (const diagnostic of report.diagnostics) {
          const editorLocation = target.value.sourceMap.toEditor(
            report.uri,
            diagnostic.range,
          );

          if (Option.isNone(editorLocation)) {
            continue;
          }

          const editorDiagnostic: vscode.Diagnostic = {
            range: editorLocation.value.range,
            message:
              typeof diagnostic.message === "string"
                ? diagnostic.message
                : diagnostic.message.value,
            // LSP numbers severities from one, VS Code from zero.
            severity: (diagnostic.severity ?? Lsp.DiagnosticSeverity.Error) - 1,
            source: diagnostic.source,
            tags: diagnostic.tags,
            code:
              diagnostic.code !== undefined && diagnostic.codeDescription
                ? {
                    value: diagnostic.code,
                    target: code.Uri.parse(diagnostic.codeDescription.href),
                  }
                : diagnostic.code,
          };
          originals.set(editorDiagnostic, {
            isCurrent: target.value.sourceMap.isCurrent,
            diagnostic,
          });
          diagnostics.push(editorDiagnostic);
        }

        // An empty report clears the previous diagnostics for this document.
        yield* collection.set(target.value.document.uri, diagnostics);
      }),
    );

    yield* Effect.forkScoped(publish);
  });

  return { register, toServer };
});
