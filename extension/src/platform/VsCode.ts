import {
  Context,
  Data,
  Effect,
  Layer,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";

declare global {
  // oxlint-disable-next-line eslint/no-var, eslint/no-underscore-dangle
  var __marimoVsCode: typeof vscode | undefined;
}
// VsCode.ts centralizes and restricts access to the VS Code API.
//
// All other modules should use type-only imports and access the API through this service.
//
// We only expose the APIs we actually need. Being selective gives us a cleaner,
// easier testing story. The goal is NOT to hide APIs that are hard to mock,
// but to limit surface area to what's necessary for correctness and clarity.
//
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as Commands from "./Commands.ts";
import * as Env from "./Env.ts";
import * as Languages from "./Languages.ts";
import * as Notebooks from "./Notebooks.ts";
import * as Scoped from "./VsCode/Scoped.ts";
import * as Window from "./Window.ts";
import * as Workspace from "./Workspace.ts";

export * as Schema from "./VsCode/Schema.ts";

export class ParseUriError extends Data.TaggedError("VsCode.ParseUriError")<{
  readonly cause: unknown;
}> {}

export interface Interface {
  /** Emits the extension directory now and whenever it changes, or `undefined` if unavailable. */
  readonly subscribeExtensionPath: (
    id: string,
  ) => Effect.Effect<Stream.Stream<string | undefined>, never, Scope.Scope>;
  readonly window: Window.Interface;
  readonly commands: Commands.Interface;
  readonly workspace: Workspace.Interface;
  readonly env: Env.Interface;
  readonly languages: Languages.Interface;
  readonly notebooks: Notebooks.Interface;
  readonly DiagnosticSeverity: typeof vscode.DiagnosticSeverity;
  readonly NotebookData: typeof vscode.NotebookData;
  readonly NotebookCellData: typeof vscode.NotebookCellData;
  readonly NotebookCellKind: typeof vscode.NotebookCellKind;
  readonly NotebookEditorRevealType: typeof vscode.NotebookEditorRevealType;
  readonly NotebookRange: typeof vscode.NotebookRange;
  readonly Range: typeof vscode.Range;
  readonly Uri: typeof vscode.Uri;
  readonly utils: {
    readonly parseUri: (
      value: string,
    ) => Result.Result<vscode.Uri, ParseUriError>;
  };
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/VsCode",
) {}

/** Creates a typed key for VS Code when clauses and clears it when the scope closes. */
export const createContextKey = Effect.fn("VsCode.createContextKey")(function* <
  A,
>(key: string, schema: Schema.Codec<A, unknown>) {
  const code = yield* Service;
  const write = (value: unknown) =>
    code.commands.executeVSCode("setContext", key, value);
  yield* Effect.addFinalizer(() => write(undefined));

  const encode = Schema.encodeEffect(schema);
  return { set: (value: A) => Effect.flatMap(encode(value), write) };
});

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Expose the raw vscode module for runtime inspection via --inspect-extensions.
    // Only active when MARIMO_DEBUG=1 (set by launch-dev.sh).
    if (process.env.MARIMO_DEBUG === "1") {
      // oxlint-disable-next-line eslint/no-underscore-dangle
      globalThis.__marimoVsCode = vscode;
    }

    const subscribeExtensionPath = Effect.fn("VsCode.subscribeExtensionPath")(
      function* (id: string) {
        const changes = yield* Scoped.subscribeEvent(
          vscode.extensions.onDidChange,
          () => undefined,
        );
        return changes.pipe(
          Stream.map(
            () => vscode.extensions.getExtension(id)?.extensionUri.fsPath,
          ),
          Stream.changes,
        );
      },
    );

    const parseUri = (value: string) =>
      Result.try({
        try: () => vscode.Uri.parse(value, /* strict*/ true),
        catch: (cause) => new ParseUriError({ cause }),
      });

    return Service.of({
      subscribeExtensionPath,
      // namespaces
      window: yield* Window.Service,
      commands: yield* Commands.Service,
      workspace: yield* Workspace.Service,
      env: yield* Env.Service,
      languages: yield* Languages.Service,
      notebooks: yield* Notebooks.Service,
      // data types
      DiagnosticSeverity: vscode.DiagnosticSeverity,
      NotebookData: vscode.NotebookData,
      NotebookCellData: vscode.NotebookCellData,
      NotebookCellKind: vscode.NotebookCellKind,
      NotebookEditorRevealType: vscode.NotebookEditorRevealType,
      NotebookRange: vscode.NotebookRange,
      Range: vscode.Range,
      Uri: vscode.Uri,
      utils: { parseUri },
    });
  }),
).pipe(
  Layer.provide([
    Window.layer,
    Workspace.layer,
    Commands.layer.pipe(Layer.provide(Window.layer)),
    Env.layer,
    Languages.layer,
    Notebooks.layer,
  ]),
);
