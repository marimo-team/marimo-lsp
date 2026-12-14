// @ts-check
/// <reference types="mocha" />
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const timers = require("node:timers/promises");

const vscode = require("vscode");

const { createTestContext } = require("./helpers.cjs");

suite("ty", () => {
  test("reports an undefined cell-local name and applies its quick fix", async function () {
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
    const independentCell = notebook.cellAt(2).document;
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
  });
});
