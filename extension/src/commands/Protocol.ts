/**
 * Declares the extension's commands and their VS Code menu entries.
 * @module
 *
 * Run `just codegen` to update contributes.commands and contributes.menus.
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import * as VsCode from "../platform/VsCode/Schema.ts";
import * as Contribution from "./Contribution.ts";

export const Rpcs = RpcGroup.make(
  Contribution.make(
    Rpc.make("marimo.debugCell", { payload: VsCode.NotebookCell }),
    {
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
    },
  ),

  Contribution.make(
    Rpc.make("marimo.openAsMarimoNotebook", {
      payload: Schema.Union([Schema.String, VsCode.Uri]),
    }),
    {
      title: "Open as marimo notebook",
      icon: "images/small-icon.png",
      menus: [
        {
          location: "editor/title",
          when: "resourceLangId == python && !notebookType && resource in marimo.notebookSources",
          group: "navigation",
        },
      ],
    },
  ),
);

export type Command = RpcGroup.Rpcs<typeof Rpcs>;
