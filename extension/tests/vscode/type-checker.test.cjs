// @ts-check
/// <reference types="mocha" />
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const timers = require("node:timers/promises");

const vscode = require("vscode");

const { createTestContext } = require("./helpers.cjs");

const checker = process.env.MARIMO_TEST_CHECKER;
assert.ok(checker);

suite(checker, () => {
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
def _(user):
    _df
    print(user)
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
    user = load("Ada", 1)
    return (user,)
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
    const [definingCell, consumingCell, independentCell, classCell, callCell] =
      notebook.getCells().map((cell) => cell.document);
    await focusCell(2);
    const diagnostics = () =>
      vscode.languages
        .getDiagnostics(independentCell.uri)
        .filter((item) => item.source === checker);
    for await (const _ of timers.setInterval(25, undefined, {
      signal: AbortSignal.timeout(20_000),
    })) {
      if (diagnostics().length) break;
    }
    const [report] = diagnostics();
    assert.match(report.message, /_df\b/);
    // Without running either cell, only _df should be undefined. The public
    // name user is defined below its first use.
    assert.deepEqual(
      diagnostics().map((item) => independentCell.getText(item.range)),
      ["_df"],
    );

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
    /** @param {number} column */
    async function completionsAt(column) {
      /** @type {vscode.CompletionList} */
      const completions = await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        independentCell.uri,
        new vscode.Position(1, column),
      );
      return completions.items.map(({ label }) =>
        typeof label === "string" ? label : label.label,
      );
    }
    assert.ok((await completionsAt(8)).includes("users"));
    // At print(us|er) the server can already exclude _df by prefix.
    const labels = await completionsAt(6);
    assert.ok(labels.includes("users"));
    assert.ok(!labels.some((label) => label.startsWith("_df")));

    // The private name before users changes its column on the server.
    const users = new vscode.Position(1, 12);
    /** @type {vscode.Location[]} */
    const [definition] = await vscode.commands.executeCommand(
      "vscode.executeDefinitionProvider",
      consumingCell.uri,
      users,
    );
    /** @type {vscode.Location[]} */
    const [declaration] = await vscode.commands.executeCommand(
      "vscode.executeDeclarationProvider",
      consumingCell.uri,
      users,
    );
    for (const target of [definition, declaration]) {
      assert.equal(target.uri.toString(), definingCell.uri.toString());
      assert.equal(definingCell.getText(target.range), "users");
    }

    /** @type {vscode.Location[]} */
    const [type] = await vscode.commands.executeCommand(
      "vscode.executeTypeDefinitionProvider",
      callCell.uri,
      new vscode.Position(0, 1),
    );
    assert.equal(type.uri.toString(), classCell.uri.toString());
    assert.equal(classCell.getText(type.range), "_User");

    /** @type {vscode.DocumentHighlight[]} */
    const highlights = await vscode.commands.executeCommand(
      "vscode.executeDocumentHighlights",
      consumingCell.uri,
      new vscode.Position(1, 7),
    );
    assert.deepEqual(
      highlights
        .sort((a, b) => a.range.start.line - b.range.start.line)
        .map(({ range, kind }) => [
          range.start.line,
          consumingCell.getText(range),
          kind,
        ]),
      [
        [0, "_df", vscode.DocumentHighlightKind.Write],
        [1, "_df", vscode.DocumentHighlightKind.Read],
      ],
    );

    /** @type {vscode.DocumentSymbol[]} */
    const symbols = await vscode.commands.executeCommand(
      "vscode.executeDocumentSymbolProvider",
      definingCell.uri,
    );
    assert.ok(symbols.some((symbol) => symbol.name === "_df"));

    /** @type {vscode.SignatureHelp} */
    const help = await vscode.commands.executeCommand(
      "vscode.executeSignatureHelpProvider",
      callCell.uri,
      new vscode.Position(0, 19),
    );
    const signature = help.signatures[help.activeSignature];
    assert.match(signature.label, /_User\b/);
    assert.equal(signature.activeParameter ?? help.activeParameter, 1);

    // ty can cancel a request while the workspace is still loading.
    let fix;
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
      fix = actions.find((action) =>
        checker === "ty"
          ? action.title.includes("Ignore")
          : action.title === "Generate variable `_df`",
      );
      if (fix) break;
    }
    assert.ok(fix?.edit && (await vscode.workspace.applyEdit(fix.edit)));
    assert.match(
      independentCell.getText(),
      checker === "ty" ? /^_df +# ty: *ignore/ : /^_df = None\n_df/,
    );

    // Wait for the checker to confirm the fix before requesting a rename.
    for await (const _ of timers.setInterval(25, undefined, {
      signal: AbortSignal.timeout(10_000),
    })) {
      if (!diagnostics().length) break;
    }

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
