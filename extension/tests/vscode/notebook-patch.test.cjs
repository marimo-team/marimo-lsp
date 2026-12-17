// @ts-check
/// <reference types="mocha" />
/** Exercise the VS Code guarantees used to patch a live notebook. */
const assert = require("node:assert/strict");
const vscode = require("vscode");
const { NotebookEdit, NotebookRange, WorkspaceEdit, workspace, commands } =
  vscode;

/** @param {string} code */
function cell(code) {
  const data = new vscode.NotebookCellData(
    vscode.NotebookCellKind.Code,
    code,
    "python",
  );
  data.metadata = { id: code };

  return data;
}

/** @type {vscode.NotebookDocument | undefined} */
let opened;
async function open() {
  const doc = await workspace.openNotebookDocument(
    "marimo-notebook",
    new vscode.NotebookData([cell("a"), cell("b")]),
  );
  opened = doc;
  const editor = await vscode.window.showNotebookDocument(doc);
  editor.selection = new NotebookRange(0, 1);
  await commands.executeCommand("notebook.cell.edit");
  return doc;
}

/** @param {vscode.NotebookDocument} doc @param {string} code */
function replace(doc, code) {
  const text = doc.cellAt(0).document;
  const edit = new WorkspaceEdit();
  edit.replace(
    text.uri,
    new vscode.Range(
      text.positionAt(0),
      text.positionAt(text.getText().length),
    ),
    code,
  );
  return edit;
}

suite("notebook patches", () => {
  // Leaving another untitled notebook open can redirect undo commands.
  teardown(async () => {
    if (!opened || opened.isClosed) return;
    await vscode.window.showNotebookDocument(opened);
    await commands.executeCommand(
      "workbench.action.revertAndCloseActiveEditor",
    );
    opened = undefined;
  });

  for (const kind of ["text", "structure", "mixed", "delete"]) {
    test(`typing races a ${kind} patch`, async () => {
      const doc = await open();
      const patch = new WorkspaceEdit();
      const old = doc.cellAt(0);
      if (kind === "delete")
        patch.set(doc.uri, [NotebookEdit.deleteCells(new NotebookRange(0, 1))]);
      else if (kind !== "text")
        patch.set(doc.uri, [NotebookEdit.insertCells(2, [cell("c")])]);
      if (kind === "text" || kind === "mixed")
        patch.set(
          doc.cellAt(0).document.uri,
          replace(doc, "remote").get(doc.cellAt(0).document.uri),
        );
      // Target the cell directly. The global type command can go to another
      // editor while VS Code changes focus between untitled notebooks.
      const editor = vscode.window.activeTextEditor;
      assert.ok(editor && editor.document === old.document);
      // Queue both requests before the extension host sees the new version.
      const typed = editor.edit((edit) =>
        edit.insert(old.document.positionAt(0), "x"),
      );
      const result = await workspace.applyEdit(patch);
      assert.equal(await typed, true);
      assert.equal(old.document.getText(), "xa");
      assert.equal(result, kind === "structure" || kind === "delete");
      // Even the rejected mixed edit has inserted C.
      assert.deepEqual(
        doc.getCells().map((c) => c.document.getText()),
        kind === "delete"
          ? ["b"]
          : kind === "text"
            ? [old.document.getText(), "b"]
            : [old.document.getText(), "b", "c"],
      );
    });
  }
  test("undo after a text patch", async () => {
    const doc = await open();
    assert.equal(await workspace.applyEdit(replace(doc, "xa")), true);
    const typed = doc.cellAt(0).document.getText();
    assert.equal(await workspace.applyEdit(replace(doc, "remote")), true);
    await commands.executeCommand("undo");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(doc.cellAt(0).document.getText(), typed);
    await commands.executeCommand("undo");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(doc.cellAt(0).document.getText(), "a");
  });
  test("delete and insert a moved cell", async () => {
    const doc = await open();
    const old = doc.cellAt(0);
    assert.equal(await workspace.applyEdit(replace(doc, "xa")), true);
    const data = cell(old.document.getText());
    data.metadata = old.metadata;
    data.outputs = [
      new vscode.NotebookCellOutput([
        vscode.NotebookCellOutputItem.text("output"),
      ]),
    ];
    const edit = new WorkspaceEdit();
    edit.set(doc.uri, [
      NotebookEdit.deleteCells(new NotebookRange(0, 1)),
      NotebookEdit.insertCells(2, [data]),
    ]);
    assert.equal(await workspace.applyEdit(edit), true);
    const moved = doc.cellAt(1);
    assert.notEqual(moved, old);
    assert.equal(moved.metadata.id, "a");
    assert.equal(
      new TextDecoder().decode(moved.outputs[0].items[0].data),
      "output",
    );

    await commands.executeCommand("notebook.cell.quitEdit");
    await commands.executeCommand("undo");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.notEqual(doc.cellAt(0), old);
    assert.equal(doc.cellAt(0).document.getText(), "xa");
    await commands.executeCommand("notebook.cell.edit");
    await commands.executeCommand("undo");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(doc.cellAt(0).document.getText(), "xa");
  });
});
