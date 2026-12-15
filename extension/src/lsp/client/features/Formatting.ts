/**
 * Requests formatting edits for a document or a range within it.
 * @module
 */
import { Effect, Option } from "effect";
import type * as vscode from "vscode";

import * as VsCode from "../../../platform/VsCode.ts";
import * as Lsp from "../../Lsp.ts";
import type * as Connection from "../Connection.ts";
import type * as Documents from "../Documents.ts";
import * as Edits from "../Edits.ts";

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
      ? yield* connection.request(Lsp.method("textDocument/rangeFormatting"), {
          ...params,
          range: serverLocation.range,
        })
      : yield* connection.request(
          Lsp.method("textDocument/formatting"),
          params,
        );

    if (!serverEdits || !sourceMap.value.isCurrent()) return undefined;
    return Edits.fromTextEdits(
      sourceMap.value,
      serverLocation.uri,
      serverEdits,
    );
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
