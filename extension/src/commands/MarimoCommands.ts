import { Schema } from "effect";

import { type CommandInvocation, marimoCommand } from "../commands.ts";
import { CommandIds } from "./CommandIds.gen.ts";
import { Invocation } from "./Invocation.ts";

const command = <
  CallArgs extends ReadonlyArray<unknown>,
  HandlerArgs extends ReadonlyArray<unknown>,
  Requirements,
>(
  id: string,
  invocation: CommandInvocation<CallArgs, HandlerArgs, Requirements>,
) => marimoCommand(id, invocation, Schema.Void);

export const MarimoCommands = {
  debugCell: command(
    CommandIds.debugCell,
    Invocation.join(
      Invocation.CommandPalette.notebookCell,
      Invocation.NotebookCellExecute.notebookCell,
    ),
  ),
  openAsMarimoNotebook: command(
    CommandIds.openAsMarimoNotebook,
    Invocation.join(
      Invocation.CommandPalette.resource,
      Invocation.EditorTitle.resource,
    ),
  ),
} as const;
