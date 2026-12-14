/**
 * Manages language features registered with VS Code.
 * @module
 */
import {
  Context,
  Effect,
  Equal,
  Equivalence,
  Layer,
  type Scope,
  Stream,
} from "effect";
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

function toWorkspaceEdit(edits: readonly DocumentEdit[]) {
  const result = new vscode.WorkspaceEdit();
  for (const edit of edits) {
    result.replace(edit.uri, edit.range, edit.newText);
  }
  return result;
}

type Provider<A, Args extends unknown[] = [position: vscode.Position]> = (
  document: vscode.TextDocument,
  ...args: Args
) => Effect.Effect<A | undefined, Error>;

/**
 * Groups the document providers supported by one language server.
 *
 * Omit unsupported features. A provider can return `undefined` when its
 * result no longer applies to the document.
 */
export interface DocumentProviders {
  readonly hover?: Provider<vscode.Hover>;
  readonly signatureHelp?: vscode.SignatureHelpProviderMetadata & {
    readonly provide: Provider<vscode.SignatureHelp>;
  };
  readonly completion?: Provider<vscode.CompletionList>;
  /** Characters that request completions automatically, such as `.` after a name. */
  readonly completionTriggerCharacters?: readonly string[];
  readonly definition?: Provider<vscode.Location[]>;
  readonly declaration?: Provider<vscode.Location[]>;
  readonly typeDefinition?: Provider<vscode.Location[]>;
  readonly implementation?: Provider<vscode.Location[]>;
  /** Provides semantic highlighting for a whole document using the server's legend. */
  readonly semanticTokens?: {
    readonly legend: vscode.SemanticTokensLegend;
    /** Requests a refresh when another document can affect highlighting. */
    readonly changes: Stream.Stream<void>;
    /** Returns VS Code's relative token data in editor coordinates. */
    readonly provide: Provider<Uint32Array, []>;
  };
  readonly documentHighlights?: Provider<vscode.DocumentHighlight[]>;
  readonly references?: Provider<
    vscode.Location[],
    [position: vscode.Position, context: vscode.ReferenceContext]
  >;
  /** Selects the name to edit before VS Code prompts for its replacement. */
  readonly prepareRename?: Provider<vscode.Range>;
  readonly rename?: Provider<
    readonly DocumentEdit[],
    [position: vscode.Position, newName: string]
  >;
  readonly documentSymbols?: Provider<vscode.DocumentSymbol[], []>;
  readonly inlayHints?: Provider<vscode.InlayHint[], [range: vscode.Range]>;
}

// VS Code distinguishes hierarchical symbols from SymbolInformation with instanceof.
function toDocumentSymbol(item: vscode.DocumentSymbol): vscode.DocumentSymbol {
  const symbol = new vscode.DocumentSymbol(
    item.name,
    item.detail,
    item.kind,
    item.range,
    item.selectionRange,
  );
  symbol.children = item.children.map(toDocumentSymbol);
  return symbol;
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
 * Closing the registration scope removes its providers and interrupts
 * their pending requests.
 */
export interface Interface {
  /** Clears diagnostics when their documents close and disposes the collection with the scope. */
  readonly createDiagnosticCollection: (
    name?: string,
  ) => Effect.Effect<DiagnosticCollection, never, Scope.Scope>;

  /** Registers the supplied providers for documents matching the selector. */
  readonly registerDocumentProviders: (
    selector: vscode.DocumentSelector,
    providers: DocumentProviders,
  ) => Effect.Effect<void, never, Scope.Scope>;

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

/** Provides access to the current window's language registrations. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Languages",
) {}

/** Implements language registrations with the VS Code extension API. */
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
              result.edit = toWorkspaceEdit(action.edits);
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

    const registerDocumentProviders = Effect.fn(
      "Languages.registerDocumentProviders",
    )(function* (
      selector: vscode.DocumentSelector,
      {
        hover,
        signatureHelp,
        completion,
        completionTriggerCharacters,
        definition,
        declaration,
        typeDefinition,
        implementation,
        semanticTokens,
        documentHighlights,
        references,
        prepareRename,
        rename,
        documentSymbols,
        inlayHints,
      }: DocumentProviders,
    ) {
      const runRequest = yield* Request.makeRunner;
      const atPosition =
        <A>(provide: Provider<A>) =>
        (
          document: vscode.TextDocument,
          position: vscode.Position,
          token: vscode.CancellationToken,
        ) =>
          runRequest(token, () => provide(document, position));

      if (hover) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerHoverProvider(selector, {
            provideHover: atPosition(hover),
          }),
        );
      }
      if (signatureHelp) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerSignatureHelpProvider(
            selector,
            {
              provideSignatureHelp: atPosition(signatureHelp.provide),
            },
            signatureHelp,
          ),
        );
      }
      if (completion) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerCompletionItemProvider(
            selector,
            {
              provideCompletionItems: atPosition(completion),
            },
            ...(completionTriggerCharacters ?? []),
          ),
        );
      }
      if (definition) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerDefinitionProvider(selector, {
            provideDefinition: atPosition(definition),
          }),
        );
      }
      if (declaration) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerDeclarationProvider(selector, {
            provideDeclaration: atPosition(declaration),
          }),
        );
      }
      if (typeDefinition) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerTypeDefinitionProvider(selector, {
            provideTypeDefinition: atPosition(typeDefinition),
          }),
        );
      }
      if (implementation) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerImplementationProvider(selector, {
            provideImplementation: atPosition(implementation),
          }),
        );
      }
      if (semanticTokens) {
        const tokenChanges = yield* Scoped.acquireDisposable(
          () => new vscode.EventEmitter<void>(),
        );
        // VS Code refreshes the edited cell automatically. This event refreshes
        // the whole provider, so wait for a pause in typing before firing it.
        yield* semanticTokens.changes.pipe(
          Stream.debounce("100 millis"),
          Stream.runForEach(() => Effect.sync(() => tokenChanges.fire())),
          Effect.forkScoped,
        );
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerDocumentSemanticTokensProvider(
            selector,
            {
              onDidChangeSemanticTokens: tokenChanges.event,
              async provideDocumentSemanticTokens(document, token) {
                const data = await runRequest(token, () =>
                  semanticTokens.provide(document),
                );
                return data && new vscode.SemanticTokens(data);
              },
            },
            semanticTokens.legend,
          ),
        );
      }
      if (documentHighlights) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerDocumentHighlightProvider(selector, {
            provideDocumentHighlights: atPosition(documentHighlights),
          }),
        );
      }
      if (references) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerReferenceProvider(selector, {
            provideReferences: (document, position, context, token) =>
              runRequest(token, () => references(document, position, context)),
          }),
        );
      }
      if (rename) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerRenameProvider(selector, {
            prepareRename: prepareRename && atPosition(prepareRename),
            async provideRenameEdits(document, position, newName, token) {
              const edits = await runRequest(token, () =>
                rename(document, position, newName),
              );
              return edits && toWorkspaceEdit(edits);
            },
          }),
        );
      }
      if (documentSymbols) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerDocumentSymbolProvider(selector, {
            provideDocumentSymbols: async (document, token) =>
              (await runRequest(token, () => documentSymbols(document)))?.map(
                toDocumentSymbol,
              ),
          }),
        );
      }
      if (inlayHints) {
        yield* Scoped.acquireDisposable(() =>
          vscode.languages.registerInlayHintsProvider(selector, {
            provideInlayHints: (document, range, token) =>
              runRequest(token, () => inlayHints(document, range)),
          }),
        );
      }
    });

    return Service.of({
      registerDocumentProviders,
      createDiagnosticCollection,
      registerCodeLensProvider,
      registerDocumentFormatter,
      registerRangeFormatter,
      registerCodeActions,
    });
  }),
);
