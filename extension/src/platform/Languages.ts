/**
 * Manages language features registered with VS Code.
 * @module
 */
import { Context, Effect, Equal, Equivalence, Layer, type Scope } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as Request from "./VsCode/Request.ts";
import * as Scoped from "./VsCode/Scoped.ts";

/** Replaces the diagnostics for one editor document, including an empty report. */
interface DiagnosticCollection {
  readonly set: (
    uri: vscode.Uri,
    diagnostics: readonly vscode.Diagnostic[],
  ) => Effect.Effect<void>;
}

// VS Code caches derived fields on URIs as it reads them. Compare the
// diagnostic link by its address so those caches don't count as edits.
const sameDiagnostics = Equivalence.Array<vscode.Diagnostic>(
  ({ code: left, ...a }, { code: right, ...b }) =>
    Equal.equals(a, b) &&
    (left === right ||
      (typeof left === "object" &&
        typeof right === "object" &&
        left.value === right.value &&
        left.target.toString() === right.target.toString())),
);

type DocumentFormatter = (
  document: vscode.TextDocument,
  options: vscode.FormattingOptions,
) => Effect.Effect<vscode.TextEdit[] | undefined, Error>;

type RangeFormatter = (
  document: vscode.TextDocument,
  range: vscode.Range,
  options: vscode.FormattingOptions,
) => Effect.Effect<vscode.TextEdit[] | undefined, Error>;

/** Replaces a range in a specific editor document, including a notebook cell. */
export type DocumentEdit = vscode.Location & { readonly newText: string };

/** Describes a code action whose edits VS Code can apply together. */
export interface CodeAction {
  readonly title: string;
  readonly kind?: string;
  readonly isPreferred?: boolean;
  readonly edits: readonly DocumentEdit[];
}

function toCodeActionKind(kind: string) {
  return vscode.CodeActionKind.Empty.append(kind);
}

type CodeActionProvider = (
  document: vscode.TextDocument,
  range: vscode.Range,
  context: vscode.CodeActionContext,
) => Effect.Effect<readonly CodeAction[], Error>;

/**
 * Registers language features for the current VS Code window.
 *
 * Each formatter returns edits for VS Code to apply, or `undefined` to skip
 * the request. Closing the registration scope removes the formatter and
 * interrupts any requests still in progress.
 */
export interface Interface {
  /** Clears diagnostics when their documents close and disposes the collection with the scope. */
  readonly createDiagnosticCollection: (
    name?: string,
  ) => Effect.Effect<DiagnosticCollection, never, Scope.Scope>;

  /** Registers inline commands above matching lines of source. */
  readonly registerCodeLensProvider: (
    selector: vscode.DocumentSelector,
    provider: vscode.CodeLensProvider,
  ) => Effect.Effect<void, never, Scope.Scope>;

  /** Registers a formatter for entire documents, including individual notebook cells. */
  readonly registerDocumentFormatter: (
    selector: vscode.DocumentSelector,
    format: DocumentFormatter,
  ) => Effect.Effect<void, never, Scope.Scope>;

  /** Registers a formatter for a selected range in a matching document. */
  readonly registerRangeFormatter: (
    selector: vscode.DocumentSelector,
    format: RangeFormatter,
  ) => Effect.Effect<void, never, Scope.Scope>;

  /** Registers actions for the editor menu and matching code actions on save. */
  readonly registerCodeActions: (
    selector: vscode.DocumentSelector,
    kinds: readonly string[] | undefined,
    provide: CodeActionProvider,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Languages",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const createDiagnosticCollection = Effect.fn(
      "Languages.createDiagnosticCollection",
    )(function* (name?: string) {
      const collection = yield* Scoped.acquireDisposable(() =>
        vscode.languages.createDiagnosticCollection(name),
      );
      yield* Scoped.acquireDisposable(() =>
        vscode.workspace.onDidCloseTextDocument((document) => {
          if (collection.has(document.uri)) {
            collection.delete(document.uri);
          }
        }),
      );

      return {
        set: (uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]) =>
          Effect.sync(() => {
            // Servers can report every cell after one edit. Only send changed
            // diagnostics across the extension host boundary.
            const previous = collection.get(uri) ?? [];
            if (!sameDiagnostics(previous, diagnostics)) {
              collection.set(uri, diagnostics);
            }
          }),
      };
    });

    const registerCodeLensProvider = Effect.fn(
      "Languages.registerCodeLensProvider",
    )(function* (
      selector: vscode.DocumentSelector,
      provider: vscode.CodeLensProvider,
    ) {
      yield* Scoped.acquireDisposable(() =>
        vscode.languages.registerCodeLensProvider(selector, provider),
      );
    });

    const registerDocumentFormatter = Effect.fn(
      "Languages.registerDocumentFormatter",
    )(function* (selector: vscode.DocumentSelector, format: DocumentFormatter) {
      const runRequest = yield* Request.makeRunner;

      yield* Scoped.acquireDisposable(() =>
        vscode.languages.registerDocumentFormattingEditProvider(selector, {
          provideDocumentFormattingEdits: (document, options, token) =>
            runRequest(token, () => format(document, options)),
        }),
      );
    });

    const registerRangeFormatter = Effect.fn(
      "Languages.registerRangeFormatter",
    )(function* (selector: vscode.DocumentSelector, format: RangeFormatter) {
      const runRequest = yield* Request.makeRunner;

      yield* Scoped.acquireDisposable(() =>
        vscode.languages.registerDocumentRangeFormattingEditProvider(selector, {
          provideDocumentRangeFormattingEdits: (
            document,
            range,
            options,
            token,
          ) => runRequest(token, () => format(document, range, options)),
        }),
      );
    });

    const registerCodeActions = Effect.fn("Languages.registerCodeActions")(
      function* (
        selector: vscode.DocumentSelector,
        kinds: readonly string[] | undefined,
        provide: CodeActionProvider,
      ) {
        const runRequest = yield* Request.makeRunner;

        const provideCodeActions: vscode.CodeActionProvider["provideCodeActions"] =
          async (document, range, context, token) => {
            const actions = await runRequest(token, () =>
              provide(document, range, context),
            );

            return actions.map((action) => {
              const kind = action.kind
                ? toCodeActionKind(action.kind)
                : undefined;
              const result = new vscode.CodeAction(action.title, kind);
              result.isPreferred = action.isPreferred;
              result.edit = new vscode.WorkspaceEdit();
              for (const edit of action.edits) {
                result.edit.replace(edit.uri, edit.range, edit.newText);
              }
              return result;
            });
          };

        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerCodeActionsProvider(
            selector,
            { provideCodeActions },
            { providedCodeActionKinds: kinds?.map(toCodeActionKind) },
          ),
        );
      },
    );

    return Service.of({
      createDiagnosticCollection,
      registerCodeLensProvider,
      registerDocumentFormatter,
      registerRangeFormatter,
      registerCodeActions,
    });
  }),
);
