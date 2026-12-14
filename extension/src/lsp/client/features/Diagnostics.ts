/**
 * Publishes language server diagnostics on the corresponding VS Code documents.
 * @module
 */
import { Effect, Option, Stream, SubscriptionRef } from "effect";
import type * as vscode from "vscode";
import * as Lsp from "vscode-languageserver-protocol";

import * as VsCode from "../../../platform/VsCode.ts";
import type * as Connection from "../Connection.ts";
import type * as Documents from "../Documents.ts";

interface Report {
  readonly isCurrent: () => boolean;
  readonly entries: { range: vscode.Range; diagnostic: Lsp.Diagnostic }[];
}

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

  const latest = new WeakMap<
    vscode.TextDocument,
    SubscriptionRef.SubscriptionRef<Report>
  >();

  // VS Code captures diagnostics before we wait for notebook edits. Ruff needs
  // the private fix data from the report for the updated notebook.
  const forRange = Effect.fn("Diagnostics.forRange")(function* (
    document: vscode.TextDocument,
    range: vscode.Range,
  ) {
    const reports = latest.get(document);
    if (!reports) {
      return [];
    }

    const current = yield* SubscriptionRef.changes(reports).pipe(
      Stream.filter((report) => report.isCurrent()),
      Stream.interruptWhen(connection.closed),
      Stream.timeout("5 seconds"),
      Stream.runHead,
    );
    if (Option.isNone(current)) {
      return [];
    }

    return current.value.entries.flatMap((entry) =>
      range.intersection(entry.range) ? [entry.diagnostic] : [],
    );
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

        const { document, sourceMap } = target.value;
        const diagnostics: vscode.Diagnostic[] = [];
        const entries: Report["entries"] = [];
        for (const diagnostic of report.diagnostics) {
          const editorDiagnostic: vscode.Diagnostic = {
            range: sourceMap.toEditorRange(report.uri, diagnostic.range),
            message: sourceMap.toEditorText(
              typeof diagnostic.message === "string"
                ? diagnostic.message
                : diagnostic.message.value,
            ),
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
          // Code actions match the editor range but send the original diagnostic
          // back to the server, including its generated names and fix data.
          entries.push({ range: editorDiagnostic.range, diagnostic });
          diagnostics.push(editorDiagnostic);
        }

        // An empty report clears the previous diagnostics for this document.
        const next = { isCurrent: sourceMap.isCurrent, entries };
        const previous = latest.get(document);
        if (previous) {
          yield* SubscriptionRef.set(previous, next);
        } else {
          latest.set(document, yield* SubscriptionRef.make(next));
        }
        yield* collection.set(document.uri, diagnostics);
      }),
    );

    yield* Effect.forkScoped(publish);
  });

  return { register, forRange };
});
