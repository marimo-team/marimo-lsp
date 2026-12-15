/**
 * Defines VS Code command RPCs and the menus that can invoke them.
 * @module
 */
import { Context, Schema } from "effect";
import type { Rpc } from "effect/rpc";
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

/** Adds VS Code metadata and allows the Command Palette to invoke the RPC without an argument. */
export function make<
  Tag extends string,
  Payload extends Schema.Top,
  Success extends Schema.Top,
  Error extends Schema.Top,
>(
  rpc: Rpc.Rpc<Tag, Payload, Success, Error>,
  metadata: Metadata<Payload["Encoded"]>,
) {
  return rpc
    .setPayload(Schema.UndefinedOr(rpc.payloadSchema))
    .annotate(Annotation, metadata);
}
