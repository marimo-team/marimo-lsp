/**
 * Defines VS Code command RPCs and the menus that can invoke them.
 * @module
 */
import { Context, Schema } from "effect";
import { Rpc } from "effect/rpc";
import type * as vscode from "vscode";

// A menu can invoke a command only if the schema accepts its argument.
type Location<Input> =
  | (vscode.Uri extends Input ? "editor/title" : never)
  | (vscode.NotebookCell extends Input ? "notebook/cell/execute" : never);

interface Metadata<Input> {
  readonly title: string;
  readonly icon: string;
  readonly enablement?: string;
  readonly menus: ReadonlyArray<{
    readonly location: Location<Input>;
    readonly when: string;
    readonly group: string;
  }>;
}

export const Annotation = Context.Service<Metadata<unknown>>(
  "@marimo/CommandContribution",
);

/** Includes the no-argument invocation from the Command Palette. */
export function make<const Tag extends string, Payload extends Schema.Top>(
  tag: Tag,
  {
    payload,
    ...metadata
  }: { readonly payload: Payload } & Metadata<Payload["Encoded"]>,
) {
  return Rpc.make(tag, { payload: Schema.UndefinedOr(payload) }).annotate(
    Annotation,
    metadata,
  );
}
