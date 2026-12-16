// @ts-check
/// <reference types="mocha" />
/** Verify which notebook metadata changes count as user edits in VS Code. */

const NodeAssert = require("node:assert");
const vscode = require("vscode");

const { createTestContext } = require("./helpers.cjs");

suite("metadata dirty tracking", () => {
  test("changing a cell name dirties a freshly opened notebook", async function () {
    await using ctx = createTestContext();
    const notebook = await ctx.writeAndOpenNotebook();

    NodeAssert.strictEqual(notebook.isDirty, false);

    const edit = new vscode.WorkspaceEdit();
    edit.set(notebook.uri, [
      vscode.NotebookEdit.updateCellMetadata(0, {
        ...notebook.cellAt(0).metadata,
        name: "renamed_cell",
      }),
    ]);
    NodeAssert.strictEqual(await vscode.workspace.applyEdit(edit), true);
    NodeAssert.strictEqual(notebook.isDirty, true);
  });

  test("changing the notebook header dirties a freshly opened notebook", async function () {
    await using ctx = createTestContext();
    const notebook = await ctx.writeAndOpenNotebook();

    NodeAssert.strictEqual(notebook.isDirty, false);

    const edit = new vscode.WorkspaceEdit();
    edit.set(notebook.uri, [
      vscode.NotebookEdit.updateNotebookMetadata({
        ...notebook.metadata,
        header: "# updated header",
      }),
    ]);
    NodeAssert.strictEqual(await vscode.workspace.applyEdit(edit), true);
    NodeAssert.strictEqual(notebook.isDirty, true);
  });
});
