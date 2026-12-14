// @ts-check
/// <reference types="mocha" />
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const timers = require("node:timers/promises");

const vscode = require("vscode");

const { createTestContext } = require("./helpers.cjs");

suite("ty", () => {
  test("shares public names and keeps private names local across edits", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const uri = await cleanup.use(createTestContext()).writeTempFile();
    await fs.writeFile(
      uri.fsPath,
      `import marimo
app = marimo.App()

@app.cell
def _():
    _df = [1, 2]
    users = len(_df)
    _d
    return (users,)

@app.cell
def _(users):
    _df = "other"
    print(_df, users)
    return

@app.cell
def _():
    _df
    return

@app.cell
def _():
    class _User:
        pass
    def load(name: str, limit: int) -> _User:
        return _User()
    return (load,)

@app.cell
def _(load):
    load("Ada", 1)
    return
`,
    );
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    const editor = await vscode.window.showNotebookDocument(notebook);
    // VS Code executes code actions and renames only for a loaded cell editor.
    async function focusCell(/** @type {number} */ index) {
      editor.selection = new vscode.NotebookRange(index, index + 1);
      editor.revealRange(
        editor.selection,
        vscode.NotebookEditorRevealType.InCenter,
      );
      await vscode.commands.executeCommand("notebook.cell.edit");
      for await (const _ of timers.setInterval(25, undefined, {
        signal: AbortSignal.timeout(5_000),
      })) {
        if (
          vscode.window.activeTextEditor?.document ===
          notebook.cellAt(index).document
        ) {
          break;
        }
      }
    }
    cleanup.defer(async () => {
      await vscode.commands.executeCommand(
        "workbench.action.revertAndCloseActiveEditor",
      );
    });
    const [definingCell, consumingCell, independentCell] = notebook
      .getCells()
      .map((cell) => cell.document);
    await focusCell(2);
    let report;
    for await (const _ of timers.setInterval(25, undefined, {
      signal: AbortSignal.timeout(20_000),
    })) {
      report = vscode.languages
        .getDiagnostics(independentCell.uri)
        .find((item) => item.source === "ty");
      if (report) break;
    }
    assert.ok(report);
    assert.match(report.message, /`_df`/);
    assert.equal(independentCell.getText(report.range), "_df");

    /** @type {vscode.CompletionList} */
    const localCompletions = await vscode.commands.executeCommand(
      "vscode.executeCompletionItemProvider",
      definingCell.uri,
      definingCell.lineAt(2).range.end,
    );
    assert.ok(
      localCompletions.items.some(
        (item) => item.label === "_df" && item.insertText === "_df",
      ),
    );
    /** @type {vscode.CompletionList} */
    const otherCellCompletions = await vscode.commands.executeCommand(
      "vscode.executeCompletionItemProvider",
      independentCell.uri,
      new vscode.Position(0, 0),
    );
    const labels = otherCellCompletions.items.map(({ label }) =>
      typeof label === "string" ? label : label.label,
    );
    assert.ok(labels.includes("users"));
    assert.ok(!labels.some((label) => label.startsWith("_df")));

    /** @type {vscode.Location[]} */
    const definitions = await vscode.commands.executeCommand(
      "vscode.executeDefinitionProvider",
      consumingCell.uri,
      new vscode.Position(1, 12),
    );
    assert.equal(definitions[0].uri.toString(), definingCell.uri.toString());
    assert.equal(definingCell.getText(definitions[0].range), "users");

    /** @type {vscode.DocumentSymbol[]} */
    const symbols = await vscode.commands.executeCommand(
      "vscode.executeDocumentSymbolProvider",
      definingCell.uri,
    );
    assert.ok(symbols.some((symbol) => symbol.name === "_df"));

    /** @type {vscode.SignatureHelp} */
    const help = await vscode.commands.executeCommand(
      "vscode.executeSignatureHelpProvider",
      notebook.cellAt(4).document.uri,
      new vscode.Position(0, 12),
    );
    const signature = help.signatures[help.activeSignature];
    assert.match(signature.label, /_User\b/);
    assert.equal(signature.activeParameter ?? help.activeParameter, 1);

    // ty can cancel a request while the workspace is still loading.
    let ignore;
    for await (const _ of timers.setInterval(50, undefined, {
      signal: AbortSignal.timeout(10_000),
    })) {
      /** @type {vscode.CodeAction[]} */
      const actions = await vscode.commands.executeCommand(
        "vscode.executeCodeActionProvider",
        independentCell.uri,
        report.range,
        "quickfix",
      );
      ignore = actions.find((action) => action.title.includes("Ignore"));
      if (ignore) break;
    }
    assert.ok(ignore?.edit && (await vscode.workspace.applyEdit(ignore.edit)));
    assert.match(independentCell.getText(), /^_df +# ty: *ignore/);

    async function rename(
      /** @type {number} */ line,
      /** @type {string} */ name,
    ) {
      /** @type {vscode.WorkspaceEdit} */
      const edit = await vscode.commands.executeCommand(
        "vscode.executeDocumentRenameProvider",
        definingCell.uri,
        new vscode.Position(line, 1),
        name,
      );
      assert.ok(await vscode.workspace.applyEdit(edit));
    }
    await focusCell(0);
    await rename(0, "_frame");
    await rename(1, "count");
    assert.equal(
      definingCell.getText(),
      "_frame = [1, 2]\ncount = len(_frame)\n_d",
    );
    assert.equal(consumingCell.getText(), '_df = "other"\nprint(_df, count)');
  });
});
