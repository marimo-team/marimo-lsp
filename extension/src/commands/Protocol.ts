/**
 * Declares the extension's commands and their VS Code menu entries.
 * @module
 *
 * Register the handler under the same command ID in ../binding/Commands.ts.
 * The Command Palette can invoke it without the argument a menu supplies.
 * Run `just codegen` to update the commands and menus in package.json.
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import * as VsCode from "../platform/VsCode/Schema.ts";
import * as Command from "./Command.ts";

export const Rpcs = RpcGroup.make(
  Rpc.make("marimo.debugCell", { payload: VsCode.NotebookCell }).pipe(
    Command.contribute({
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
  ),

  Rpc.make("marimo.openAsMarimoNotebook", {
    payload: Schema.Union([Schema.String, VsCode.Uri]),
  }).pipe(
    Command.contribute({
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
  ),

  Rpc.make("marimo.restartLanguageServers").pipe(
    Command.contribute({
      title: "Restart Language Servers",
      icon: "$(refresh)",
      menus: [],
    }),
  ),
);

export type CommandRpc = RpcGroup.Rpcs<typeof Rpcs>;
