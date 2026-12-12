/**
 * Builds VS Code notebook outputs with one item per display slot.
 *
 * @module
 */
import type * as vscode from "vscode";

type Output = vscode.NotebookCellOutput;

export interface Interface {
  readonly text: (value: string, mime?: string) => Output;
  readonly json: (value: unknown, mime: string) => Output;
  readonly binary: (value: Uint8Array, mime: string) => Output;
  readonly stdout: (value: string) => Output;
  readonly stderr: (value: string) => Output;
  readonly error: (error: Error) => Output;
}

/** Creates single-item outputs for independent slots in the notebook editor. */
export function make(
  api: Pick<typeof vscode, "NotebookCellOutput" | "NotebookCellOutputItem">,
): Interface {
  const Item = api.NotebookCellOutputItem;
  const output = (value: vscode.NotebookCellOutputItem) =>
    new api.NotebookCellOutput([value]);
  return {
    text: (value, mime) => output(Item.text(value, mime)),
    json: (value, mime) => output(Item.json(value, mime)),
    binary: (value, mime) => output(new Item(value, mime)),
    stdout: (value) => output(Item.stdout(value)),
    stderr: (value) => output(Item.stderr(value)),
    error: (error) => output(Item.error(error)),
  };
}
