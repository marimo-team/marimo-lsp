/**
 * Declares the extension's commands and their VS Code menu entries.
 * @module
 *
 * Run `just codegen` to update contributes.commands and contributes.menus.
 */
import { Context, Schema, String } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import * as VsCode from "../platform/VsCode/Schema.ts";

export const Contribution = Context.Service<{
  readonly title: string;
  readonly icon: string;
  readonly enablement?: string;
  readonly menus: ReadonlyArray<{
    readonly location: "editor/title" | "notebook/cell/execute";
    readonly when: string;
    readonly group: string;
  }>;
}>("@marimo/CommandContribution");

export const Rpcs = RpcGroup.make(
  Rpc.make("DebugCell", {
    payload: Schema.UndefinedOr(VsCode.NotebookCell),
  }).annotate(Contribution, {
    title: "Debug cell",
    icon: "$(debug-alt-small)",
    enablement: "notebookType == 'marimo-notebook'",
    menus: [
      {
        location: "notebook/cell/execute",
        when: "notebookType == 'marimo-notebook' && notebookCellType == code",
        group: "marimoCellExecute@0",
      },
    ],
  }),

  Rpc.make("OpenAsMarimoNotebook", {
    payload: Schema.UndefinedOr(Schema.Union([Schema.String, VsCode.Uri])),
  }).annotate(Contribution, {
    title: "Open as marimo notebook",
    icon: "images/small-icon.png",
    menus: [
      {
        location: "editor/title",
        when: "resourceLangId == python && !notebookType && resource in marimo.notebookSources",
        group: "navigation",
      },
    ],
  }),
);

/** Returns the public VS Code command ID for a declared RPC. */
export function commandId(name: RpcGroup.Rpcs<typeof Rpcs>["_tag"]) {
  return `marimo.${String.uncapitalize(name)}`;
}
