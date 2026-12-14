/**
 * Provides quick fixes and notebook actions that edit one or more cells.
 * @module
 */
import { Effect, Option } from "effect";
import type * as vscode from "vscode";
import * as Lsp from "vscode-languageserver-protocol";

import type * as Languages from "../../../platform/Languages.ts";
import * as VsCode from "../../../platform/VsCode.ts";
import type * as Connection from "../Connection.ts";
import type * as Documents from "../Documents.ts";

/** Requests actions with edits included so VS Code can apply them directly. */
export function onBuildClientCapabilities(draft: Lsp.ClientCapabilities): void {
  draft.textDocument ??= {};
  draft.textDocument.codeAction = {
    codeActionLiteralSupport: {
      codeActionKind: {
        valueSet: [
          Lsp.CodeActionKind.QuickFix,
          Lsp.CodeActionKind.Source,
          Lsp.CodeActionKind.SourceFixAll,
          Lsp.CodeActionKind.SourceOrganizeImports,
          "notebook",
        ],
      },
    },
    isPreferredSupport: true,
  };
}

/** Registers the action kinds advertised by the server for this document session. */
export const register = Effect.fn("CodeActions.register")(function* (
  connection: Connection.Interface,
  session: Documents.Session,
  diagnosticsForRange: (
    document: vscode.TextDocument,
    range: vscode.Range,
  ) => Effect.Effect<Lsp.Diagnostic[]>,
) {
  const provider = connection.capabilities.codeActionProvider;
  if (!provider) {
    return;
  }

  const code = yield* VsCode.Service;
  const provide = Effect.fn("CodeActions.provide")(function* (
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
  ) {
    const sourceMap = yield* session.waitForSync(document);
    if (Option.isNone(sourceMap)) {
      return [];
    }

    const only = context.only?.value;
    const diagnostics =
      !only || only.startsWith(Lsp.CodeActionKind.QuickFix)
        ? yield* diagnosticsForRange(document, range)
        : [];
    if (!sourceMap.value.isCurrent()) {
      return [];
    }

    const serverLocation = sourceMap.value.toServer(document, range);
    const actions = yield* connection.request(Lsp.CodeActionRequest.type, {
      textDocument: { uri: serverLocation.uri },
      range: serverLocation.range,
      context: {
        diagnostics,
        only: only ? [only] : undefined,
        triggerKind: context.triggerKind,
      },
    });

    // A notebook action can depend on cells other than the one that requested it.
    if (!actions || !sourceMap.value.isCurrent()) {
      return [];
    }

    return actions.flatMap<Languages.CodeAction>((action) => {
      // We advertise inline edits, so there is no second request or command to run.
      if (
        !("edit" in action) ||
        !action.edit?.changes ||
        action.command ||
        action.disabled
      ) {
        return [];
      }

      const edits = [];
      for (const [uri, changes] of Object.entries(action.edit.changes)) {
        for (const change of changes) {
          const editorLocation = sourceMap.value.toEditor(uri, change.range);
          if (Option.isNone(editorLocation)) {
            // Never offer a partial fix when a cell cannot be mapped.
            return [];
          }

          edits.push({ ...editorLocation.value, newText: change.newText });
        }
      }

      if (edits.length === 0) {
        return [];
      }

      return {
        title: action.title,
        kind: action.kind,
        isPreferred: action.isPreferred,
        edits,
      };
    });
  });

  yield* code.languages.registerCodeActions(
    session.selector,
    typeof provider === "object" ? provider.codeActionKinds : undefined,
    provide,
  );
});
