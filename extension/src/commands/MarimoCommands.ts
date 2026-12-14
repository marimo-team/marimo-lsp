import { Schema } from "effect";

import { marimoCommand } from "../commands.ts";
import { CommandIds } from "./CommandIds.gen.ts";
import { Invocation } from "./Invocation.ts";

export const MarimoCommands = {
  debugCell: marimoCommand(
    CommandIds.debugCell,
    Invocation.join(
      Invocation.CommandPalette.notebookCell,
      Invocation.NotebookCellExecute.notebookCell,
    ),
    Schema.Void,
  ),
  openAsMarimoNotebook: marimoCommand(
    CommandIds.openAsMarimoNotebook,
    Invocation.join(
      Invocation.CommandPalette.resource,
      Invocation.EditorTitle.resource,
      Invocation.CodeLens.resource,
    ),
    Schema.Void,
  ),
} as const;
