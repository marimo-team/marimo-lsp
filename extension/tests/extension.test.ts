import * as Vitest from "@effect/vitest";

import * as pkg from "../package.json";
import { commandContributedSurfaces, commandId } from "../src/commands.ts";
import { MarimoCommands } from "../src/commands/MarimoCommands.ts";
import { NOTEBOOK_TYPE } from "../src/constants.ts";

// The extension-host suite covers activation. These check that package.json
// matches the command table.

const commands = Object.values(MarimoCommands);
// The package.json menu each contributed invocation surface is listed under.
const MENUS: Record<string, string> = {
  editorTitle: "editor/title",
  fileNew: "file/newFile",
  notebookCellExecute: "notebook/cell/execute",
  notebookCellTitle: "notebook/cell/title",
  notebookToolbar: "notebook/toolbar",
  viewItemContext: "view/item/context",
  viewTitle: "view/title",
};
const menus: Record<string, ReadonlyArray<{ readonly command: string }>> = pkg
  .contributes.menus;

Vitest.describe("package.json", () => {
  Vitest.it("contributes exactly the defined commands", () => {
    Vitest.expect(
      new Set(pkg.contributes.commands.map((c) => c.command)),
    ).toEqual(new Set(commands.map(commandId)));
  });

  Vitest.it("places each command on the menus it is invoked from", () => {
    for (const command of commands) {
      for (const surface of commandContributedSurfaces(command)) {
        // Contributed commands are in the palette unless a menu hides them.
        if (surface === "commandPalette") continue;
        Vitest.expect(
          menus[MENUS[surface]]?.map((item) => item.command) ?? [],
          `${commandId(command)} on ${surface}`,
        ).toContain(commandId(command));
      }
    }
  });

  Vitest.it("only lists defined commands in menus", () => {
    const defined = new Set(commands.map(commandId));
    for (const [surface, items] of Object.entries(menus)) {
      for (const item of items) {
        Vitest.expect(defined.has(item.command), surface).toBe(true);
      }
    }
  });

  Vitest.it("contributes one notebook type", () => {
    Vitest.expect(pkg.contributes.notebooks.map((n) => n.type)).toEqual([
      NOTEBOOK_TYPE,
    ]);
  });
});
