import type * as vscode from "vscode";

import type builtinCommandCatalog from "../builtin-command-catalog.json";

type NotebookCellRange = {
  readonly start: number;
  readonly end: number;
};

type NotebookCellCommandTarget = {
  readonly ranges: ReadonlyArray<NotebookCellRange>;
  readonly document?: vscode.Uri;
};

/**
 * Built-in commands the extension actually executes.
 *
 * VS Code exposes `executeCommand` as a string plus `any[]`; it does not
 * publish a machine-readable signature registry. Keep this small catalog
 * aligned with the call sites and verify its enumerable IDs against VS Code
 * in the extension integration suite. `commands.getCommands()` omits some
 * executable commands, including `setContext` and `vscode.openWith`.
 */
interface VscodeCommandMap {
  readonly "extension.open": {
    readonly args: [extensionId: string];
    readonly result: void;
  };
  readonly "notebook.cell.collapseCellInput": {
    readonly args: [target: NotebookCellCommandTarget];
    readonly result: void;
  };
  readonly "notebook.cell.execute": {
    readonly args: [target: NotebookCellCommandTarget];
    readonly result: void;
  };
  readonly "notebook.cell.expandCellInput": {
    readonly args: [target: NotebookCellCommandTarget];
    readonly result: void;
  };
  readonly "notebook.selectKernel": {
    readonly args: [
      target: {
        readonly notebookEditor: vscode.NotebookEditor;
        readonly id: string;
        readonly extension: string;
      },
    ];
    readonly result: void;
  };
  readonly "outline.focus": {
    readonly args: [];
    readonly result: void;
  };
  readonly setContext: {
    readonly args: [key: string, value: unknown];
    readonly result: void;
  };
  readonly "vscode.openWith": {
    readonly args: [resource: vscode.Uri, viewId: string];
    readonly result: void;
  };
  readonly "workbench.action.openSettings": {
    readonly args: [query?: string];
    readonly result: void;
  };
  readonly "workbench.action.reloadWindow": {
    readonly args: [];
    readonly result: void;
  };
  readonly "workbench.extensions.installExtension": {
    readonly args: [extensionId: string];
    readonly result: void;
  };
}

export type VscodeBuiltinCommand = keyof typeof builtinCommandCatalog;
export type VscodeCommandArgs<C extends VscodeBuiltinCommand> =
  VscodeCommandMap[C]["args"];
export type VscodeCommandResult<C extends VscodeBuiltinCommand> =
  VscodeCommandMap[C]["result"];
