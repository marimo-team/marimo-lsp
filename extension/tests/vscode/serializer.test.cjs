// @ts-check
/// <reference types="mocha" />
/** Exercise the public open command and force a real save of canonical source. */
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const vscode = require("vscode");

const { CommandIds } = require("../../src/commands/CommandIds.gen.ts");
const { createTestContext } = require("./helpers.cjs");

suite("notebook serializer", () => {
  test("offers a CodeLens only at a top-level marimo declaration", async () => {
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    await fs.writeFile(
      uri.fsPath,
      "# app = marimo.App()\napp: marimo.App = marimo.App()\n",
    );
    await vscode.window.showTextDocument(uri);
    await vscode.extensions
      .getExtension("marimo-team.vscode-marimo")
      ?.activate();

    /** @type {vscode.CodeLens[]} */
    const lenses = await vscode.commands.executeCommand(
      "vscode.executeCodeLensProvider",
      uri,
    );
    const open = lenses.find(
      (lens) => lens.command?.command === CommandIds.openAsMarimoNotebook,
    );
    assert.equal(open?.range.start.line, 1);
    assert.equal(open.command?.arguments?.[0].toString(), uri.toString());
  });

  test("opens the active Python file as cells and round-trips marimo's bytes", async function () {
    // The first open activates the extensions and loads Pyodide on a cold runner.
    this.timeout(60_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    const original = await fs.readFile(uri.fsPath);
    await vscode.window.showTextDocument(uri);
    // VS Code can publish the active editor after the command completes.
    using listeners = new DisposableStack();
    /** @type {Promise<vscode.NotebookDocument>} */
    const opened = new Promise((resolve) => {
      const listener = vscode.window.onDidChangeActiveNotebookEditor(
        (editor) => {
          if (editor?.notebook.uri.toString() === uri.toString()) {
            resolve(editor.notebook);
          }
        },
      );
      listeners.defer(() => listener.dispose());
    });
    await vscode.commands.executeCommand(CommandIds.openAsMarimoNotebook);
    const notebook = await opened;
    assert.equal(notebook.notebookType, "marimo-notebook");
    assert.deepEqual(
      notebook.getCells().map((cell) => cell.metadata.id),
      ["Hbol", "MJUe", "vblA"],
    );
    assert.ok(
      notebook
        .getCells()
        .every(
          (cell) =>
            cell.document.languageId === "mo-python" &&
            cell.kind === vscode.NotebookCellKind.Code,
        ),
    );
    const cell = notebook.cellAt(0);
    assert.equal(cell.metadata.name, "imports");
    assert.equal(cell.metadata.config.hide_code, true);
    assert.equal(notebook.metadata.app_config.width, "medium");
    assert.match(notebook.metadata.header, /# \/\/\/ script/);

    // Saving a clean notebook can skip serialization. Write an edit to disk,
    // then restore the cell and save again before comparing the full file.
    const text = cell.document.getText();
    async function saveCell(/** @type {string} */ source) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        cell.document.uri,
        new vscode.Range(
          cell.document.positionAt(0),
          cell.document.positionAt(cell.document.getText().length),
        ),
        source,
      );
      assert.ok(await vscode.workspace.applyEdit(edit));
      assert.ok(cell.notebook.isDirty);
      assert.ok(await cell.notebook.save());
    }
    await saveCell(text + "\n# edited in VS Code");
    assert.match(await fs.readFile(uri.fsPath, "utf8"), /# edited in VS Code/);
    await saveCell(text);
    assert.deepEqual(await fs.readFile(uri.fsPath), original);
  });
});
