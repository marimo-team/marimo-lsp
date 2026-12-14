import { Context, Effect, Layer, Option, Scope, Stream } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as Scoped from "./VsCode/Scoped.ts";

export interface Interface {
  readonly showSaveDialog: (
    options?: vscode.SaveDialogOptions,
  ) => Effect.Effect<Option.Option<vscode.Uri>>;
  readonly showInformationMessage: <T extends string>(
    message: string,
    options?: vscode.MessageOptions & { items?: readonly T[] },
  ) => Effect.Effect<Option.Option<T>>;
  readonly showWarningMessage: <T extends string>(
    message: string,
    options?: vscode.MessageOptions & { items?: readonly T[] },
  ) => Effect.Effect<Option.Option<T>>;
  readonly showErrorMessage: <T extends string>(
    message: string,
    options?: vscode.MessageOptions & { items?: readonly T[] },
  ) => Effect.Effect<Option.Option<T>>;
  readonly createLogOutputChannel: (
    name: string,
  ) => Effect.Effect<vscode.LogOutputChannel, never, Scope.Scope>;
  readonly getActiveNotebookEditor: Effect.Effect<
    Option.Option<vscode.NotebookEditor>
  >;
  readonly getVisibleNotebookEditors: Effect.Effect<
    readonly vscode.NotebookEditor[]
  >;
  readonly getActiveTextEditor: Effect.Effect<Option.Option<vscode.TextEditor>>;
  readonly closeTextEditorTab: (
    uri: vscode.Uri,
  ) => Effect.Effect<boolean | void>;
  /** Emits visible documents when the editors, text, or language mode change. */
  readonly visibleTextDocumentChanges: Stream.Stream<
    readonly vscode.TextDocument[]
  >;
  /** Emits the visible notebook editors on subscription and whenever the list changes. */
  readonly visibleNotebookEditorsChanges: Stream.Stream<
    readonly vscode.NotebookEditor[]
  >;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Window",
) {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const api = vscode.window;
    const visibleDocuments = () =>
      api.visibleTextEditors.map((editor) => editor.document);
    const visibleTextDocumentChanges = Stream.unwrap(
      Scoped.subscribeEvent((emit) => {
        const updateIfVisible = (document: vscode.TextDocument) => {
          const documents = visibleDocuments();
          if (documents.includes(document)) {
            emit(documents);
          }
        };

        return vscode.Disposable.from(
          api.onDidChangeVisibleTextEditors(() => emit(visibleDocuments())),
          // Changing a document's language reopens it without editing its contents.
          vscode.workspace.onDidOpenTextDocument(updateIfVisible),
          vscode.workspace.onDidChangeTextDocument((event) => {
            if (event.contentChanges.length > 0) {
              updateIfVisible(event.document);
            }
          }),
        );
      }, visibleDocuments),
    );

    const showSaveDialog = Effect.fn("Window.showSaveDialog")(function* (
      options?: vscode.SaveDialogOptions,
    ) {
      const uri = yield* Effect.promise(() => api.showSaveDialog(options));
      return Option.fromNullishOr(uri);
    });

    const showInformationMessage = Effect.fn("Window.showInformationMessage")(
      function* <T extends string>(
        message: string,
        options: vscode.MessageOptions & { items?: readonly T[] } = {},
      ) {
        const { items = [], ...rest } = options;
        const selected = yield* Effect.promise(() =>
          api.showInformationMessage(message, rest, ...items),
        );
        return Option.fromNullishOr(selected);
      },
    );

    const showWarningMessage = Effect.fn("Window.showWarningMessage")(
      function* <T extends string>(
        message: string,
        options: vscode.MessageOptions & { items?: readonly T[] } = {},
      ) {
        const { items = [], ...rest } = options;
        const selected = yield* Effect.promise(() =>
          api.showWarningMessage(message, rest, ...items),
        );
        return Option.fromNullishOr(selected);
      },
    );

    const showErrorMessage = Effect.fn("Window.showErrorMessage")(function* <
      T extends string,
    >(
      message: string,
      options: vscode.MessageOptions & { items?: readonly T[] } = {},
    ) {
      const { items = [], ...rest } = options;
      const selected = yield* Effect.promise(() =>
        api.showErrorMessage(message, rest, ...items),
      );
      return Option.fromNullishOr(selected);
    });

    const createLogOutputChannel = Effect.fn("Window.createLogOutputChannel")(
      function* (name: string) {
        return yield* Scoped.acquireDisposable(() =>
          api.createOutputChannel(name, { log: true }),
        );
      },
    );

    const closeTextEditorTab = Effect.fn("Window.closeTextEditorTab")(
      function* (uri: vscode.Uri) {
        const tab = Option.fromNullishOr(
          api.tabGroups.all
            .flatMap((group) => group.tabs)
            .find(
              (tab) =>
                tab.input instanceof vscode.TabInputText &&
                tab.input.uri.toString() === uri.toString(),
            ),
        );
        if (Option.isNone(tab)) {
          return undefined;
        }

        return yield* Effect.promise(() => api.tabGroups.close(tab.value));
      },
    );

    return Service.of({
      showSaveDialog,
      showInformationMessage,
      showWarningMessage,
      showErrorMessage,
      createLogOutputChannel,
      getActiveNotebookEditor: Effect.sync(() =>
        Option.fromNullishOr(api.activeNotebookEditor),
      ),
      getVisibleNotebookEditors: Effect.sync(() => api.visibleNotebookEditors),
      getActiveTextEditor: Effect.sync(() =>
        Option.fromNullishOr(api.activeTextEditor),
      ),
      closeTextEditorTab,
      visibleTextDocumentChanges,
      visibleNotebookEditorsChanges: Stream.unwrap(
        Scoped.subscribeEvent(
          api.onDidChangeVisibleNotebookEditors,
          () => api.visibleNotebookEditors,
        ),
      ),
    });
  }),
);
