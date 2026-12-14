// @ts-check
/// <reference types="mocha" />
const NodeAssert = require("node:assert/strict");
const NodeFs = require("node:fs/promises");
const NodeTimers = require("node:timers/promises");

const vscode = require("vscode");

const { createTestContext } = require("./helpers.cjs");

/**
 * Opens two unformatted cells with the definition of x below its use.
 * @param {AsyncDisposableStack} cleanup
 * @param {vscode.Uri} [target]
 */
async function openNotebook(cleanup, target) {
  const uri =
    target ?? (await cleanup.use(createTestContext()).writeTempFile());
  await NodeFs.writeFile(
    uri.fsPath,
    `import marimo
app = marimo.App()

@app.cell
def _(x):
    print(x+missing)
    print(1+2)
    return

@app.cell
def _():
    x=10
    return (x,)
`,
  );
  const notebook = await vscode.workspace.openNotebookDocument(uri);
  await vscode.window.showNotebookDocument(notebook);
  cleanup.defer(async () => {
    if (vscode.window.activeNotebookEditor?.notebook === notebook) {
      await vscode.commands.executeCommand(
        "workbench.action.revertAndCloseActiveEditor",
      );
    }
  });

  return notebook;
}

async function setSetting(
  /** @type {AsyncDisposableStack} */ cleanup,
  /** @type {string} */ key,
  /** @type {unknown} */ value,
) {
  const config = vscode.workspace.getConfiguration();
  const previous = config.inspect(key)?.globalValue;
  await config.update(key, value, vscode.ConfigurationTarget.Global);
  cleanup.defer(async () => {
    await config.update(key, previous, vscode.ConfigurationTarget.Global);
  });
}

async function waitForReports(
  /** @type {vscode.TextDocument} */ document,
  /** @type {(reports: vscode.Diagnostic[]) => boolean} */ matches,
) {
  const deadline = Date.now() + 15_000;
  /** @type {vscode.Diagnostic[]} */
  let reports = [];
  for await (const _ of NodeTimers.setInterval(25)) {
    reports = vscode.languages
      .getDiagnostics(document.uri)
      .filter((report) => report.source === "Ruff");
    if (matches(reports)) {
      return reports;
    }
    if (Date.now() >= deadline) {
      break;
    }
  }
  const messages = reports.map((report) => report.message);
  throw new Error(
    `Timed out waiting for Ruff on ${document.uri.toString()}. Last reports: ${JSON.stringify(messages)}`,
  );
}

function rule(/** @type {vscode.Diagnostic} */ report) {
  return typeof report.code === "object" ? report.code.value : report.code;
}

suite("Ruff", () => {
  test("applies editor and project settings to an open notebook", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    NodeAssert.ok(root);
    const directory = await NodeFs.mkdtemp(
      vscode.Uri.joinPath(root, "ruff-test-").fsPath,
    );
    cleanup.defer(() => NodeFs.rm(directory, { recursive: true, force: true }));
    const folder = vscode.Uri.file(directory);
    const config = vscode.Uri.joinPath(folder, "ruff.toml").fsPath;
    // Start Ruff with the project in place. Linux can miss a file created
    // before the workspace watcher starts watching its new directory.
    {
      await using settings = new AsyncDisposableStack();
      await setSetting(settings, "ruff.enable", false);
      await NodeFs.writeFile(config, '[lint]\nselect = ["F821"]\n');
    }
    const notebook = await openNotebook(
      cleanup,
      vscode.Uri.joinPath(folder, "notebook.py"),
    );
    const cell = notebook.cellAt(0).document;
    const reportsMissing = (/** @type {vscode.Diagnostic[]} */ reports) =>
      reports.length === 1 && rule(reports[0]) === "F821";
    await waitForReports(cell, reportsMissing);

    await NodeFs.writeFile(config, '[lint]\nselect = ["T201"]\n');
    await waitForReports(
      cell,
      (reports) =>
        reports.length === 2 &&
        reports.every((report) => rule(report) === "T201"),
    );

    await setSetting(cleanup, "ruff.lint.select", ["F821"]);
    await waitForReports(cell, reportsMissing);
  });

  test("restarts Ruff with a fallback when interpreter lookup fails", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const notebook = await openNotebook(cleanup);
    const cell = notebook.cellAt(0).document;
    await waitForReports(cell, (reports) => reports.length === 1);

    {
      await using settings = new AsyncDisposableStack();
      await setSetting(settings, "ruff.enable", false);
      await waitForReports(cell, (reports) => reports.length === 0);

      // A failed lookup can write to stdout. That output is not a Ruff path.
      await setSetting(cleanup, "ruff.interpreter", [
        process.platform === "win32"
          ? "${workspaceFolder}/.venv/Scripts/python.exe"
          : "${workspaceFolder}/.venv/bin/python",
        "-c",
        "print('lookup failed'); raise SystemExit(1)",
      ]);
    }

    await waitForReports(cell, (reports) => reports.length === 1);
  });

  test("tracks dependencies across cells and clears reports for deleted cells", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const notebook = await openNotebook(cleanup);
    const consumer = notebook.cellAt(0).document;
    const definition = notebook.cellAt(1).document;

    const [report] = await waitForReports(
      consumer,
      (reports) => reports.length === 1,
    );
    NodeAssert.equal(consumer.getText(report.range), "missing");
    NodeAssert.equal(report.severity, vscode.DiagnosticSeverity.Error);
    NodeAssert.equal(rule(report), "F821");

    // Only the definition changes. The report belongs to the unchanged first cell.
    const edit = new vscode.WorkspaceEdit();
    edit.insert(
      definition.uri,
      definition.positionAt(definition.getText().length),
      "\nmissing = 1",
    );
    NodeAssert.ok(await vscode.workspace.applyEdit(edit));
    await waitForReports(consumer, (reports) => reports.length === 0);

    const remove = new vscode.WorkspaceEdit();
    remove.set(notebook.uri, [
      vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(1, 2)),
    ]);
    NodeAssert.ok(await vscode.workspace.applyEdit(remove));
    await waitForReports(consumer, (reports) => reports.length === 2);

    const clear = new vscode.WorkspaceEdit();
    clear.set(notebook.uri, [
      vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(0, 1)),
    ]);
    NodeAssert.ok(await vscode.workspace.applyEdit(clear));
    await waitForReports(consumer, (reports) => reports.length === 0);
  });

  test("offers a quick fix immediately after editing another cell", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const notebook = await openNotebook(cleanup);
    const cell = notebook.cellAt(1).document;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(cell.uri, cell.positionAt(0), "import sys\n\n");
    NodeAssert.ok(await vscode.workspace.applyEdit(edit));

    const [report] = await waitForReports(
      cell,
      (reports) => reports.length === 1,
    );

    // Ask before Ruff has republished the unused import for the new snapshot.
    const other = notebook.cellAt(0).document;
    const change = new vscode.WorkspaceEdit();
    change.insert(other.uri, other.positionAt(0), "print(x)\n");
    NodeAssert.ok(await vscode.workspace.applyEdit(change));

    /** @type {vscode.CodeAction[]} */
    const actions = await vscode.commands.executeCommand(
      "vscode.executeCodeActionProvider",
      cell.uri,
      report.range,
      "quickfix",
    );
    const remove = actions.find((action) =>
      action.title.includes("Remove unused import"),
    );
    NodeAssert.ok(remove?.edit);
    NodeAssert.ok(await vscode.workspace.applyEdit(remove.edit));
    NodeAssert.equal(cell.getText().trim(), "x=10");
  });

  test("organizes imports across cells and fixes unused imports on save", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    await setSetting(cleanup, "notebook.codeActionsOnSave", {
      "notebook.source.fixAll.ruff": "explicit",
    });

    const notebook = await openNotebook(cleanup);
    const first = notebook.cellAt(0).document;
    const second = notebook.cellAt(1).document;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(
      first.uri,
      first.positionAt(0),
      "import sys\nimport os\nprint(os.name)\n",
    );
    edit.insert(
      second.uri,
      second.positionAt(0),
      "import typing\nimport math\nprint(math.pi)\n",
    );
    NodeAssert.ok(await vscode.workspace.applyEdit(edit));
    // The unused import moves when Ruff sorts the block. Wait for its
    // diagnostic at the current position regardless of other enabled rules.
    const reportsTyping = (/** @type {vscode.Diagnostic[]} */ reports) =>
      reports.some((report) => second.getText(report.range) === "typing");
    await waitForReports(second, reportsTyping);

    /** @type {vscode.CodeAction[]} */
    const actions = await vscode.commands.executeCommand(
      "vscode.executeCodeActionProvider",
      first.uri,
      first.lineAt(0).range,
      "notebook.source.organizeImports",
    );
    const organize = actions.find(
      (action) => action.kind?.value === "notebook.source.organizeImports.ruff",
    );
    NodeAssert.ok(organize?.edit);
    NodeAssert.ok(await vscode.workspace.applyEdit(organize.edit));
    NodeAssert.match(first.getText(), /^import os\nimport sys/);
    NodeAssert.match(second.getText(), /^import math\nimport typing/);

    await waitForReports(second, reportsTyping);
    NodeAssert.ok(await notebook.save());
    const saved = await NodeFs.readFile(notebook.uri.fsPath, "utf8");
    NodeAssert.doesNotMatch(saved, /import (sys|typing)/);
    NodeAssert.match(saved, /import os/);
    NodeAssert.match(saved, /import math/);
  });

  test("formats a selection, a cell, and the whole notebook", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const notebook = await openNotebook(cleanup);
    const first = notebook.cellAt(0).document;
    const second = notebook.cellAt(1).document;

    /** @type {vscode.TextEdit[]} */
    const rangeEdits = await vscode.commands.executeCommand(
      "vscode.executeFormatRangeProvider",
      first.uri,
      first.lineAt(0).range,
      { tabSize: 4, insertSpaces: true },
    );
    const edit = new vscode.WorkspaceEdit();
    edit.set(first.uri, rangeEdits);
    NodeAssert.ok(await vscode.workspace.applyEdit(edit));
    NodeAssert.equal(first.getText(), "print(x + missing)\nprint(1+2)");

    await vscode.commands.executeCommand("notebook.cell.edit");

    // VS Code can finish the command before the cell gains focus.
    for await (const _ of NodeTimers.setInterval(25, undefined, {
      signal: AbortSignal.timeout(5_000),
    })) {
      if (vscode.window.activeTextEditor?.document === first) {
        break;
      }
    }

    await vscode.commands.executeCommand("notebook.formatCell");
    NodeAssert.equal(first.getText(), "print(x + missing)\nprint(1 + 2)");
    NodeAssert.equal(second.getText(), "x=10");

    await vscode.commands.executeCommand("notebook.format");
    NodeAssert.equal(second.getText(), "x = 10");
  });

  test("formats notebook cells on save when enabled", async function () {
    this.timeout(60_000);
    await using cleanup = new AsyncDisposableStack();
    const notebook = await openNotebook(cleanup);
    await setSetting(cleanup, "notebook.formatOnSave.enabled", true);

    const cell = notebook.cellAt(1).document;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(cell.uri, cell.lineAt(0).range, "x=42");
    NodeAssert.ok(await vscode.workspace.applyEdit(edit));
    NodeAssert.ok(await notebook.save());
    NodeAssert.equal(cell.getText(), "x = 42");
    NodeAssert.match(
      await NodeFs.readFile(notebook.uri.fsPath, "utf8"),
      /x = 42/,
    );
  });
});
