/**
 * Connects VS Code's Python editing and navigation requests to a synchronized document.
 * @module
 */
import { Effect, Option } from "effect";
import type * as vscode from "vscode";

import * as VsCode from "../../../platform/VsCode.ts";
import * as Lsp from "../../Lsp.ts";
import type * as Connection from "../Connection.ts";
import type * as Documents from "../Documents.ts";
import * as Edits from "../Edits.ts";

/** Advertises the response formats this client can translate in one request. */
export function onBuildClientCapabilities(draft: Lsp.ClientCapabilities) {
  draft.textDocument ??= {};
  draft.textDocument.hover = {
    contentFormat: [Lsp.MarkupKind.Markdown, Lsp.MarkupKind.PlainText],
  };
  draft.textDocument.signatureHelp = {
    signatureInformation: { activeParameterSupport: true },
  };
  draft.textDocument.completion = { completionItem: {} };
  draft.textDocument.definition = {};
  draft.textDocument.declaration = {};
  draft.textDocument.typeDefinition = {};
  draft.textDocument.implementation = {};
  draft.textDocument.semanticTokens = {
    requests: { full: true },
    tokenTypes: Object.values(Lsp.SemanticTokenTypes),
    tokenModifiers: Object.values(Lsp.SemanticTokenModifiers),
    formats: ["relative"],
  };
  draft.textDocument.documentHighlight = {};
  draft.textDocument.references = {};
  draft.textDocument.rename = { prepareSupport: true };
  draft.textDocument.documentSymbol = {
    hierarchicalDocumentSymbolSupport: true,
  };
  draft.textDocument.inlayHint = {};
}

function markupText(value: string | { readonly value: string }) {
  return typeof value === "string" ? value : value.value;
}

function toHover(
  sourceMap: Documents.SourceMap,
  result: Lsp.Hover | null,
  uri: string,
): vscode.Hover | undefined {
  if (!result) return undefined;
  const contents = Array.isArray(result.contents)
    ? result.contents
    : [result.contents];
  return {
    contents: contents.map((item) => {
      const value = sourceMap.toEditorText(markupText(item));
      return typeof item !== "string" && "language" in item
        ? { language: item.language, value }
        : value;
    }),
    range: result.range && sourceMap.toEditorRange(uri, result.range),
  };
}

function toSignatureHelp(
  { toEditorText }: Documents.SourceMap,
  result: Lsp.SignatureHelp | null,
): vscode.SignatureHelp | undefined {
  if (!result) return undefined;
  return {
    activeSignature: result.activeSignature ?? 0,
    activeParameter: result.activeParameter ?? 0,
    signatures: result.signatures.map((signature) => ({
      label: toEditorText(signature.label),
      documentation:
        signature.documentation &&
        toEditorText(markupText(signature.documentation)),
      activeParameter: signature.activeParameter ?? undefined,
      parameters: (signature.parameters ?? []).map(
        ({ label, documentation }) => ({
          // Offsets refer to the original signature, before we remove the tags.
          label: toEditorText(
            typeof label === "string" ? label : signature.label.slice(...label),
          ),
          documentation:
            documentation && toEditorText(markupText(documentation)),
        }),
      ),
    })),
  };
}

function toLocations(
  sourceMap: Documents.SourceMap,
  result: Lsp.Definition | Lsp.LocationLink[] | null,
) {
  if (!result) return undefined;
  return (Array.isArray(result) ? result : [result]).flatMap((location) =>
    Option.toArray(
      "targetUri" in location
        ? sourceMap.toEditor(location.targetUri, location.targetSelectionRange)
        : sourceMap.toEditor(location.uri, location.range),
    ),
  );
}

/**
 * Translates semantic token positions and lengths into editor coordinates.
 *
 * Each column offset is relative to the start of the previous token on
 * the same line. Removing a cell-local tag changes both the token's length
 * and the next offset. The first token on each line uses an absolute column.
 */
function toSemanticTokenData(
  sourceMap: Documents.SourceMap,
  result: Lsp.SemanticTokens | null,
  uri: string,
) {
  if (!result) return undefined;
  const data = new Uint32Array(result.data);
  let line = 0;
  let serverColumn = 0;
  let editorColumn = 0;
  // Each group stores the line delta, column delta, length, type and modifiers.
  for (let i = 0; i < data.length; i += 5) {
    if (data[i]) {
      line += data[i];
      serverColumn = 0;
      editorColumn = 0;
    }
    serverColumn += data[i + 1];
    const { start, end } = sourceMap.toEditorRange(
      uri,
      Lsp.Range.create(line, serverColumn, line, serverColumn + data[i + 2]),
    );
    data[i + 1] = start.character - editorColumn;
    data[i + 2] = end.character - start.character;
    editorColumn = start.character;
  }
  return data;
}

function toCompletionList(
  sourceMap: Documents.SourceMap,
  result: Lsp.CompletionList | Lsp.CompletionItem[] | null,
  uri: string,
): vscode.CompletionList | undefined {
  if (!result) return undefined;
  const items = Array.isArray(result) ? result : result.items;
  const { toEditorText } = sourceMap;
  return {
    isIncomplete: !Array.isArray(result) && result.isIncomplete,
    items: items.flatMap<vscode.CompletionItem>((item) => {
      // Two cells can define _df. Once the tag is removed, both labels look alike.
      if (!sourceMap.isCompletionVisible(uri, item.label)) return [];
      const edit = item.textEdit;
      const insertText = edit?.newText ?? item.insertText;
      const range =
        edit &&
        sourceMap.toEditorRange(
          uri,
          "range" in edit ? edit.range : edit.replace,
        );
      const documentation = item.documentation;
      return {
        label: toEditorText(item.label),
        // LSP numbers completion and symbol kinds from one, VS Code from zero.
        kind: item.kind && item.kind - 1,
        detail: item.detail && toEditorText(item.detail),
        documentation: documentation && toEditorText(markupText(documentation)),
        sortText: item.sortText && toEditorText(item.sortText),
        filterText: item.filterText && toEditorText(item.filterText),
        insertText: insertText && toEditorText(insertText),
        range,
        additionalTextEdits:
          item.additionalTextEdits &&
          Edits.fromTextEdits(sourceMap, uri, item.additionalTextEdits),
        preselect: item.preselect,
      };
    }),
  };
}

function toDocumentSymbols(
  sourceMap: Documents.SourceMap,
  items: (Lsp.DocumentSymbol | Lsp.SymbolInformation)[] | null,
  uri: string,
): vscode.DocumentSymbol[] {
  return (items ?? []).map<vscode.DocumentSymbol>((item) => {
    const range = sourceMap.toEditorRange(
      uri,
      "location" in item ? item.location.range : item.range,
    );
    return {
      name: sourceMap.toEditorText(item.name),
      detail: sourceMap.toEditorText(
        "detail" in item ? (item.detail ?? "") : "",
      ),
      kind: item.kind - 1,
      range,
      selectionRange:
        "selectionRange" in item
          ? sourceMap.toEditorRange(uri, item.selectionRange)
          : range,
      children:
        "children" in item && item.children
          ? toDocumentSymbols(sourceMap, item.children, uri)
          : [],
    };
  });
}

function toInlayHints(
  sourceMap: Documents.SourceMap,
  items: Lsp.InlayHint[] | null,
  uri: string,
) {
  return (items ?? []).map<vscode.InlayHint>((item) => {
    const position = sourceMap.toEditorRange(
      uri,
      Lsp.Range.create(item.position, item.position),
    ).start;
    const label =
      typeof item.label === "string"
        ? item.label
        : item.label.map((part) => part.value).join("");
    const tooltip = item.tooltip;
    return {
      position,
      label: sourceMap.toEditorText(label),
      kind: item.kind,
      paddingLeft: item.paddingLeft,
      paddingRight: item.paddingRight,
      tooltip: tooltip && sourceMap.toEditorText(markupText(tooltip)),
      textEdits:
        item.textEdits && Edits.fromTextEdits(sourceMap, uri, item.textEdits),
    };
  });
}

function toPositionParams({
  uri,
  range,
}: Lsp.Location): Lsp.TextDocumentPositionParams {
  return { textDocument: { uri }, position: range.start };
}

// Pyrefly can cancel these requests while processing notebook edits.
const retryableMethods = new Set<keyof Lsp.Requests>([
  "textDocument/rename",
  "textDocument/implementation",
]);

type NavigationMethod =
  | "textDocument/definition"
  | "textDocument/declaration"
  | "textDocument/typeDefinition"
  | "textDocument/implementation";

/**
 * Registers the document features advertised by the server for this session.
 *
 * Each request waits for synchronization and translates its response with
 * the same source map. An edit in any cell can make the result obsolete.
 */
export const register = Effect.fn("DocumentFeatures.register")(function* (
  connection: Connection.Interface,
  session: Documents.Session,
) {
  const code = yield* VsCode.Service;
  const { capabilities } = connection;

  const request = Effect.fn("DocumentFeatures.request")(function* <
    M extends keyof Lsp.Requests,
    A,
  >(
    document: vscode.TextDocument,
    selection: vscode.Position | vscode.Range | undefined,
    method: M,
    toParams: (location: Lsp.Location) => Lsp.Requests[M]["params"],
    translate: (
      sourceMap: Documents.SourceMap,
      result: Lsp.Requests[M]["result"],
      uri: string,
    ) => A,
  ) {
    const sourceMap = Option.getOrUndefined(
      yield* session.waitForSync(document),
    );
    if (!sourceMap) return undefined;
    let range: vscode.Range | undefined;
    if (selection) {
      range =
        "start" in selection ? selection : new code.Range(selection, selection);
    }
    const location = sourceMap.toServer(document, range);
    const result = yield* connection.request(method, toParams(location)).pipe(
      // A retry only computes the result. VS Code applies any edits once
      // and interrupts this effect if the user cancels the request.
      Effect.retry({
        times: 1,
        while: (error) =>
          error.code === Lsp.ErrorCodes.RequestCancelled &&
          retryableMethods.has(method) &&
          sourceMap.isCurrent(),
      }),
      Effect.catchIf(
        (error) => error.code === Lsp.ErrorCodes.RequestCancelled,
        () => Effect.succeed(undefined),
      ),
    );
    if (result === undefined || !sourceMap.isCurrent()) return undefined;
    return translate(sourceMap, result, location.uri);
  });

  const navigationProvider =
    (method: NavigationMethod) =>
    (document: vscode.TextDocument, position: vscode.Position) =>
      request(document, position, method, toPositionParams, toLocations);

  yield* code.languages.registerDocumentProviders(session.selector, {
    hover: capabilities.hoverProvider
      ? (document, position) =>
          request(
            document,
            position,
            "textDocument/hover",
            toPositionParams,
            toHover,
          )
      : undefined,
    signatureHelp: capabilities.signatureHelpProvider
      ? {
          triggerCharacters:
            capabilities.signatureHelpProvider.triggerCharacters ?? [],
          retriggerCharacters:
            capabilities.signatureHelpProvider.retriggerCharacters ?? [],
          provide: (document, position) =>
            request(
              document,
              position,
              "textDocument/signatureHelp",
              toPositionParams,
              toSignatureHelp,
            ),
        }
      : undefined,
    completionTriggerCharacters:
      capabilities.completionProvider?.triggerCharacters,
    completion: capabilities.completionProvider
      ? (document, position) =>
          request(
            document,
            position,
            "textDocument/completion",
            toPositionParams,
            toCompletionList,
          )
      : undefined,
    definition: capabilities.definitionProvider
      ? navigationProvider("textDocument/definition")
      : undefined,
    declaration: capabilities.declarationProvider
      ? navigationProvider("textDocument/declaration")
      : undefined,
    typeDefinition: capabilities.typeDefinitionProvider
      ? navigationProvider("textDocument/typeDefinition")
      : undefined,
    implementation: capabilities.implementationProvider
      ? navigationProvider("textDocument/implementation")
      : undefined,
    semanticTokens: capabilities.semanticTokensProvider?.full
      ? {
          legend: capabilities.semanticTokensProvider.legend,
          changes: session.changes,
          provide: (document) =>
            request(
              document,
              undefined,
              "textDocument/semanticTokens/full",
              ({ uri }) => ({ textDocument: { uri } }),
              toSemanticTokenData,
            ),
        }
      : undefined,
    documentHighlights: capabilities.documentHighlightProvider
      ? (document, position) =>
          request(
            document,
            position,
            "textDocument/documentHighlight",
            toPositionParams,
            (sourceMap, highlights, uri) => {
              // Pyrefly can include a definition from another cell. Highlights
              // carry no URI, so check the name at each range in this cell.
              const word = document.getWordRangeAtPosition(position);
              if (!word) return undefined;
              const name = document.getText(word);
              return highlights
                ?.map(({ range, kind }) => ({
                  range: sourceMap.toEditorRange(uri, range),
                  // LSP numbers Text, Read and Write from one, VS Code from zero.
                  kind: (kind ?? Lsp.DocumentHighlightKind.Text) - 1,
                }))
                .filter(({ range }) => document.getText(range) === name);
            },
          )
      : undefined,
    references: capabilities.referencesProvider
      ? (document, position, context) =>
          request(
            document,
            position,
            "textDocument/references",
            (location) => ({
              ...toPositionParams(location),
              context,
            }),
            toLocations,
          )
      : undefined,
    prepareRename:
      typeof capabilities.renameProvider === "object" &&
      capabilities.renameProvider.prepareProvider
        ? (document, position) =>
            request(
              document,
              position,
              "textDocument/prepareRename",
              toPositionParams,
              (sourceMap, result, uri) => {
                if (!result || "defaultBehavior" in result) return undefined;
                const range = "range" in result ? result.range : result;
                return sourceMap.toEditorRange(uri, range);
              },
            )
        : undefined,
    // Only the target position is rewritten. The new name is editor text.
    rename: capabilities.renameProvider
      ? (document, position, newName) =>
          request(
            document,
            position,
            "textDocument/rename",
            (location) => ({
              ...toPositionParams(location),
              newName,
            }),
            (sourceMap, result) =>
              result
                ? Edits.fromWorkspaceEdit(sourceMap, result, newName)
                : undefined,
          )
      : undefined,
    documentSymbols: capabilities.documentSymbolProvider
      ? (document) =>
          request(
            document,
            undefined,
            "textDocument/documentSymbol",
            ({ uri }) => ({ textDocument: { uri } }),
            toDocumentSymbols,
          )
      : undefined,
    inlayHints: capabilities.inlayHintProvider
      ? (document, range) =>
          request(
            document,
            range,
            "textDocument/inlayHint",
            ({ uri, range }) => ({ textDocument: { uri }, range }),
            toInlayHints,
          )
      : undefined,
  });
});
