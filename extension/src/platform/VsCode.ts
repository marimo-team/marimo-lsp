import { Context, Data, Effect, Layer, Option, Result } from "effect";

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
import * as Notebooks from "./Notebooks.ts";
import * as Window from "./Window.ts";
import * as Workspace from "./Workspace.ts";

export class ParseUriError extends Data.TaggedError("VsCode.ParseUriError")<{
  readonly cause: unknown;
}> {}

export interface Interface {
  readonly window: Window.Interface;
  readonly commands: Commands.Interface;
  readonly workspace: Workspace.Interface;
  readonly env: Env.Interface;
  readonly notebooks: Notebooks.Interface;
  readonly NotebookData: typeof vscode.NotebookData;
  readonly NotebookCellData: typeof vscode.NotebookCellData;
  readonly NotebookCellKind: typeof vscode.NotebookCellKind;
  readonly NotebookCellOutput: typeof vscode.NotebookCellOutput;
  readonly NotebookCellOutputItem: typeof vscode.NotebookCellOutputItem;
  readonly NotebookEditorRevealType: typeof vscode.NotebookEditorRevealType;
  readonly NotebookEdit: typeof vscode.NotebookEdit;
  readonly NotebookRange: typeof vscode.NotebookRange;
  readonly WorkspaceEdit: typeof vscode.WorkspaceEdit;
  readonly Uri: typeof vscode.Uri;
  readonly extensions: {
    readonly getExtension: <T = unknown>(
      extensionId: string,
    ) => Option.Option<vscode.Extension<T>>;
  };
  readonly utils: {
    readonly parseUri: (
      value: string,
    ) => Result.Result<vscode.Uri, ParseUriError>;
  };
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/VsCode",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Expose the raw vscode module for runtime inspection via --inspect-extensions.
    // Only active when MARIMO_DEBUG=1 (set by launch-dev.sh).
    if (process.env.MARIMO_DEBUG === "1") {
      // oxlint-disable-next-line eslint/no-underscore-dangle
      globalThis.__marimoVsCode = vscode;
    }

    const getExtension = <T = unknown>(extensionId: string) =>
      Option.fromNullishOr(vscode.extensions.getExtension<T>(extensionId));

    const parseUri = (value: string) =>
      Result.try({
        try: () => vscode.Uri.parse(value, /* strict*/ true),
        catch: (cause) => new ParseUriError({ cause }),
      });

    return Service.of({
      // namespaces
      window: yield* Window.Service,
      commands: yield* Commands.Service,
      workspace: yield* Workspace.Service,
      env: yield* Env.Service,
      notebooks: yield* Notebooks.Service,
      // data types
      NotebookData: vscode.NotebookData,
      NotebookCellData: vscode.NotebookCellData,
      NotebookCellKind: vscode.NotebookCellKind,
      NotebookCellOutput: vscode.NotebookCellOutput,
      NotebookCellOutputItem: vscode.NotebookCellOutputItem,
      NotebookEditorRevealType: vscode.NotebookEditorRevealType,
      NotebookEdit: vscode.NotebookEdit,
      NotebookRange: vscode.NotebookRange,
      WorkspaceEdit: vscode.WorkspaceEdit,
      Uri: vscode.Uri,
      extensions: { getExtension },
      utils: { parseUri },
    });
  }),
).pipe(
  Layer.provide([
    Window.layer,
    Workspace.layer,
    Commands.defaultLayer,
    Env.layer,
    Notebooks.layer,
  ]),
);
