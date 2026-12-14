import { Context, Data, Effect, Layer, Result, Schema } from "effect";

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
import * as Window from "./Window.ts";
import * as Workspace from "./Workspace.ts";

export * as Schema from "./VsCode/Schema.ts";

export class ParseUriError extends Data.TaggedError("VsCode.ParseUriError")<{
  readonly cause: unknown;
}> {}

export interface Interface {
  /** Locates an installed extension without activating it. */
  readonly getExtensionUri: (
    id: string,
  ) => Effect.Effect<vscode.Uri | undefined>;
  /** Creates a typed key for VS Code when clauses and clears it when the scope closes. */
  readonly createContextKey: ReturnType<typeof makeCreateContextKey>;
  readonly window: Window.Interface;
  readonly commands: Commands.Interface;
  readonly workspace: Workspace.Interface;
  readonly env: Env.Interface;
  readonly languages: Languages.Interface;
  readonly notebooks: Notebooks.Interface;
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

/** Binds context keys to the commands for one VS Code window. */
export const makeCreateContextKey = (commands: Commands.Interface) =>
  Effect.fn("VsCode.createContextKey")(function* <A>(
    key: string,
    schema: Schema.Codec<A, unknown>,
  ) {
    const write = (value: unknown) =>
      commands.executeVSCode("setContext", key, value);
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

    const getExtensionUri = Effect.fn("VsCode.getExtensionUri")((id: string) =>
      Effect.sync(() => vscode.extensions.getExtension(id)?.extensionUri),
    );

    const parseUri = (value: string) =>
      Result.try({
        try: () => vscode.Uri.parse(value, /* strict*/ true),
        catch: (cause) => new ParseUriError({ cause }),
      });

    const commands = yield* Commands.Service;

    return Service.of({
      getExtensionUri,
      createContextKey: makeCreateContextKey(commands),
      // namespaces
      window: yield* Window.Service,
      commands,
      workspace: yield* Workspace.Service,
      env: yield* Env.Service,
      languages: yield* Languages.Service,
      notebooks: yield* Notebooks.Service,
      // data types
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
    Commands.defaultLayer,
    Env.layer,
    Languages.layer,
    Notebooks.layer,
  ]),
);
