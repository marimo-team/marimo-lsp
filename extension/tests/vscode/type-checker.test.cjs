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
    class Base:
        def label(self): ...
    return (Base,)

@app.cell
def _(Base):
    class _User(Base):
        def label(self): return "admin"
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
    const [
      definingCell,
      consumingCell,
      diagnosticCell,
      baseClassCell,
      subclassCell,
      callCell,
    ] = notebook.getCells().map((cell) => cell.document);
    await focusCell(2);
    const getDiagnostics = () =>
      vscode.languages
        .getDiagnostics(diagnosticCell.uri)
        .filter((item) => item.source === checker);
    for await (const _ of timers.setInterval(25, undefined, {
      signal: AbortSignal.timeout(20_000),
    })) {
      if (getDiagnostics().length) break;
    }
    // Even before the notebook runs, `user` resolves to its definition below.
    // The other cells' definitions of `_df` stay private.
    const diagnostics = getDiagnostics();
    assert.equal(diagnostics.length, 1);
    const [diagnostic] = diagnostics;
    assert.equal(diagnosticCell.getText(diagnostic.range), "_df");
    assert.match(diagnostic.message, /_df\b/);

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

    /** Returns completion labels at the given column in `print(user)`. */
    async function completionLabelsAt(/** @type {number} */ column) {
      /** @type {vscode.CompletionList} */
      const completions = await vscode.commands.executeCommand(
        "vscode.executeCompletionItemProvider",
        diagnosticCell.uri,
        new vscode.Position(1, column),
      );
      return completions.items.map(({ label }) =>
        typeof label === "string" ? label : label.label,
      );
    }
    assert.ok((await completionLabelsAt(8)).includes("users"));
    // Check `print(|user)` too. At `print(us|er)` the prefix alone can hide `_df`.
    const labels = await completionLabelsAt(6);
    assert.ok(labels.includes("users"));
    assert.ok(!labels.some((label) => label.startsWith("_df")));

    // Rewriting `_df` shifts the column of `users` on the server.
    const usersPosition = new vscode.Position(1, 12);
    /** @type {vscode.Location[]} */
    const [definition] = await vscode.commands.executeCommand(
      "vscode.executeDefinitionProvider",
      consumingCell.uri,
      usersPosition,
    );
    /** @type {vscode.Location[]} */
    const [declaration] = await vscode.commands.executeCommand(
      "vscode.executeDeclarationProvider",
      consumingCell.uri,
      usersPosition,
    );
    for (const target of [definition, declaration]) {
      assert.equal(target.uri.toString(), definingCell.uri.toString());
      assert.equal(definingCell.getText(target.range), "users");
    }

    /** @type {vscode.Location[]} */
    const [typeDefinition] = await vscode.commands.executeCommand(
      "vscode.executeTypeDefinitionProvider",
      callCell.uri,
      new vscode.Position(0, 1),
    );
    assert.equal(typeDefinition.uri.toString(), subclassCell.uri.toString());
    assert.equal(subclassCell.getText(typeDefinition.range), "_User");

    /** @type {vscode.Location[]} */
    const implementations = await vscode.commands.executeCommand(
      "vscode.executeImplementationProvider",
      baseClassCell.uri,
      new vscode.Position(1, 9),
    );
    // ty also returns the base method. Both checkers must find the override.
    assert.ok(
      implementations.some(
        ({ uri, range }) =>
          uri.toString() === subclassCell.uri.toString() &&
          subclassCell.getText(range) === "label",
      ),
    );

    /** @type {vscode.SemanticTokens} */
    const tokens = await vscode.commands.executeCommand(
      "vscode.provideDocumentSemanticTokens",
      consumingCell.uri,
    );
    // Check the text under each token. Rewriting `_df` shifts `users` on the
    // same line. Ignore punctuation, which only Pyrefly highlights.
    const highlightedNames = [];
    let line = 0;
    let column = 0;
    for (let i = 0; i < tokens.data.length; i += 5) {
      const [lineDelta, columnDelta, length] = tokens.data.subarray(i, i + 3);
      line += lineDelta;
      column = lineDelta ? columnDelta : column + columnDelta;
      const text = consumingCell
        .lineAt(line)
        .text.slice(column, column + length);
      if (text === "_df" || text === "users") highlightedNames.push(text);
    }
    assert.deepEqual(highlightedNames, ["_df", "_df", "users"]);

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

    // The checker can cancel a quick fix while it loads the workspace.
    let fix;
    for await (const _ of timers.setInterval(50, undefined, {
      signal: AbortSignal.timeout(10_000),
    })) {
      /** @type {vscode.CodeAction[]} */
      const actions = await vscode.commands.executeCommand(
        "vscode.executeCodeActionProvider",
        diagnosticCell.uri,
        diagnostic.range,
        "quickfix",
      );
      fix = actions.find((action) =>
        checker === "ty"
          ? action.title.includes("Ignore")
          : /Generate variable.*\b_df\b/.test(action.title),
      );
      if (fix) break;
    }
    assert.ok(fix?.edit && (await vscode.workspace.applyEdit(fix.edit)));
    if (checker === "Pyrefly") {
      assert.match(diagnosticCell.getText(), /^_df\s*=/m);
    }

    // Wait for the checker to clear the diagnostic before renaming a symbol.
    for await (const _ of timers.setInterval(25, undefined, {
      signal: AbortSignal.timeout(10_000),
    })) {
      if (!getDiagnostics().length) break;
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
