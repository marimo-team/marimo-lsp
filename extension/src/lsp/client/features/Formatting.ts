/**
 * Requests formatting edits for a document or a range within it.
 * @module
 */
import { Effect, Option } from "effect";
import type * as vscode from "vscode";
import * as Lsp from "vscode-languageserver-protocol";

import * as VsCode from "../../../platform/VsCode.ts";
import type * as Connection from "../Connection.ts";
import type * as Documents from "../Documents.ts";

/** Advertises support for document and range formatting. */
export function onBuildClientCapabilities(draft: Lsp.ClientCapabilities): void {
  draft.textDocument ??= {};
  draft.textDocument.formatting = {};
  draft.textDocument.rangeFormatting = {};
}

/**
 * Registers the server's supported formatters for documents in this session.
 *
 * VS Code calls the document formatter once per matching cell when formatting
 * a notebook, including on save. Closing the scope removes the providers
 * and cancels pending requests.
 */
export const register = Effect.fn("Formatting.register")(function* (
  connection: Connection.Interface,
  session: Documents.Session,
) {
  const code = yield* VsCode.Service;

  const format = Effect.fn("Formatting.format")(function* (
    document: vscode.TextDocument,
    options: vscode.FormattingOptions,
    selection?: vscode.Range,
  ) {
    const requestedVersion = document.version;
    const sourceMap = yield* session.waitForSync(document);

    if (Option.isNone(sourceMap)) {
      return undefined;
    }

    const serverLocation = sourceMap.value.toServer(document, selection);

    const files = yield* code.workspace.getConfiguration("files", document);
    const params: Lsp.DocumentFormattingParams = {
      textDocument: { uri: serverLocation.uri },
      options: {
        tabSize: options.tabSize,
        insertSpaces: options.insertSpaces,
        trimTrailingWhitespace: files.get<boolean>("trimTrailingWhitespace"),
        trimFinalNewlines: files.get<boolean>("trimFinalNewlines"),
        insertFinalNewline: files.get<boolean>("insertFinalNewline"),
      },
    };

    const serverEdits = selection
      ? yield* connection.request(Lsp.DocumentRangeFormattingRequest.type, {
          ...params,
          range: serverLocation.range,
        })
      : yield* connection.request(Lsp.DocumentFormattingRequest.type, params);

    // The user may have edited the document while the server was formatting it.
    if (
      !serverEdits ||
      document.isClosed ||
      document.version !== requestedVersion
    ) {
      return undefined;
    }

    const editorEdits: vscode.TextEdit[] = [];
    for (const edit of serverEdits) {
      const editorLocation = sourceMap.value.toEditor(
        serverLocation.uri,
        edit.range,
      );

      // Applying only part of a formatting response can leave the cell invalid.
      if (
        Option.isNone(editorLocation) ||
        editorLocation.value.uri.toString() !== document.uri.toString()
      ) {
        return undefined;
      }

      editorEdits.push({
        range: editorLocation.value.range,
        newText: edit.newText,
      });
    }

    return editorEdits;
  });

  if (connection.capabilities.documentFormattingProvider) {
    yield* code.languages.registerDocumentFormatter(session.selector, format);
  }

  if (connection.capabilities.documentRangeFormattingProvider) {
    yield* code.languages.registerRangeFormatter(
      session.selector,
      (document, range, options) => format(document, options, range),
    );
  }
});
