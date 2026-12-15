import { Schema } from "effect";

import { marimoCommand } from "../commands.ts";
import { Invocation } from "./Invocation.ts";
import * as Protocol from "./Protocol.ts";

export const MarimoCommands = {
  debugCell: marimoCommand(
    Protocol.commandId("DebugCell"),
    Invocation.join(
      Invocation.CommandPalette.notebookCell,
      Invocation.NotebookCellExecute.notebookCell,
    ),
    Schema.Void,
  ),
  openAsMarimoNotebook: marimoCommand(
    Protocol.commandId("OpenAsMarimoNotebook"),
    Invocation.join(
      Invocation.CommandPalette.resource,
      Invocation.EditorTitle.resource,
      Invocation.CodeLens.resource,
    ),
    Schema.Void,
  ),
} as const;
