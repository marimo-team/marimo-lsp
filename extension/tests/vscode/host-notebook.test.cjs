// @ts-check
/// <reference types="mocha" />
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const {
  setInterval: ticks,
  setTimeout: delay,
} = require("node:timers/promises");
const vscode = require("vscode");
const { PythonExtension } = require("@vscode/python-extension");
const { createTestContext } = require("./helpers.cjs");

/**
 * Runs one cell and waits for its own or a dependent cell's next execution summary.
 *
 * @param {vscode.NotebookCell} cell
 * @param {vscode.NotebookCell} observedCell Cell whose completion to await.
 */
async function runCell(cell, observedCell = cell) {
  const previous = observedCell.executionSummary?.timing?.endTime;
  using listeners = new DisposableStack();
  const ended = new Promise((resolve) => {
    const sub = vscode.workspace.onDidChangeNotebookDocument((e) => {
      const change = e.cellChanges.find(
        (change) =>
          change.cell === observedCell &&
          change.executionSummary?.success !== undefined &&
          change.executionSummary.timing?.endTime !== previous,
      );
      if (change) resolve(change.executionSummary?.success);
    });
    listeners.defer(() => sub.dispose());
  });
  await vscode.commands.executeCommand("notebook.cell.execute", {
    ranges: [{ start: cell.index, end: cell.index + 1 }],
    document: cell.notebook.uri,
  });
  return await ended;
}

/**
 * Reads all output items as text for assertions.
 *
 * @param {vscode.NotebookCell} cell
 */
function outputText(cell) {
  return cell.outputs
    .flatMap((o) => o.items)
    .map((i) => Buffer.from(i.data).toString())
    .join("");
}

/**
 * Selects the controller for the repository interpreter or another discovered environment.
 *
 * @param {vscode.NotebookDocument} notebook
 * @param {"repository" | "other"} environmentChoice
 */
async function selectKernel(notebook, environmentChoice = "repository") {
  const editor = await vscode.window.showNotebookDocument(notebook);
  const python = await PythonExtension.api();
  await python.environments.refreshEnvironments();
  const executable = path.resolve(
    __dirname,
    "../../../.venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  const env = python.environments.known.find((env) => {
    const isRepositoryEnvironment =
      env.executable.uri?.fsPath === executable || env.path === executable;
    return environmentChoice === "repository"
      ? isRepositoryEnvironment
      : !isRepositoryEnvironment;
  });
  assert.ok(
    env,
    `Python discovery did not find the ${environmentChoice} environment among ${python.environments.known.map((env) => env.path).join(", ")}`,
  );
  const selected = await vscode.commands.executeCommand(
    "notebook.selectKernel",
    {
      notebookEditor: editor,
      id: `marimo-${env.path}`,
      extension: "marimo-team.vscode-marimo",
    },
  );
  assert.ok(selected, `selected the controller for ${env.path}`);
}

/**
 * Polls until the condition holds or the test times out.
 *
 * @param {() => boolean} check
 */
async function waitUntil(check) {
  for await (const _ of ticks(25, undefined, {
    signal: AbortSignal.timeout(30_000),
  })) {
    if (check()) return;
  }
}
suite("host notebook controller", () => {
  test("split editors share outputs and keep the kernel after closing the first view", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    await fs.writeFile(
      uri.fsPath,
      [
        "import marimo",
        "app = marimo.App()",
        "",
        "@app.cell",
        "def _():",
        "    import os as _os",
        "    print(_os.getpid())",
        "    return",
        "",
      ].join("\n"),
    );
    const doc = await vscode.workspace.openNotebookDocument(uri);
    await selectKernel(doc);
    const first = vscode.window.activeNotebookEditor;
    assert.ok(first);
    const second = await vscode.window.showNotebookDocument(doc, {
      viewColumn: vscode.ViewColumn.Beside,
    });
    assert.notEqual(first.viewColumn, second.viewColumn);
    assert.equal(first.notebook, second.notebook);
    assert.equal(await runCell(second.notebook.cellAt(0)), true);
    const pid = outputText(first.notebook.cellAt(0)).trim();
    assert.match(pid, /^\d+$/);
    assert.equal(outputText(second.notebook.cellAt(0)).trim(), pid);
    await vscode.window.showNotebookDocument(doc, {
      viewColumn: first.viewColumn,
    });
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await vscode.window.showNotebookDocument(doc, {
      viewColumn: second.viewColumn,
    });
    assert.equal(await runCell(second.notebook.cellAt(0)), true);
    assert.equal(outputText(second.notebook.cellAt(0)).trim(), pid);
  });

  test("displays a dependent cell's output when only its upstream cell is run", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    await fs.writeFile(
      path.join(path.dirname(uri.fsPath), "pyproject.toml"),
      '[tool.marimo.runtime]\non_cell_change = "autorun"\n',
    );
    await fs.writeFile(
      uri.fsPath,
      [
        "import marimo",
        "app = marimo.App()",
        "",
        "@app.cell",
        "def _():",
        "    x = 2",
        "    return (x,)",
        "",
        "@app.cell",
        "def _(x):",
        "    x * 2",
        "    return",
        "",
      ].join("\n"),
    );
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    await selectKernel(notebook);
    const [upstream, dependent] = notebook.getCells();
    assert.equal(await runCell(dependent), true, outputText(dependent));
    assert.match(outputText(dependent), /4/);

    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      upstream.document.uri,
      upstream.document.lineAt(0).range,
      "x = 10",
    );
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.equal(
      await runCell(upstream, dependent),
      true,
      outputText(dependent),
    );
    assert.match(outputText(dependent), /20/);
    assert.equal(upstream.outputs.length, 0);
  });

  test("changing the picker during a run does not publish that run's completion under the new controller", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    const directory = path.dirname(uri.fsPath);
    const release = path.join(directory, "release");
    await fs.writeFile(
      uri.fsPath,
      [
        "import marimo",
        "app = marimo.App()",
        "",
        "@app.cell",
        "def _():",
        "    from pathlib import Path",
        "    import time as _time",
        "    print('started in A', flush=True)",
        "    while not Path('release').exists():",
        "        _time.sleep(0.025)",
        "    print('finished in A', flush=True)",
        "    return (Path,)",
        "",
        "@app.cell",
        "def _(Path):",
        "    Path('done').touch()",
        "    return",
        "",
      ].join("\n"),
    );
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    const cell = notebook.cellAt(0);
    await selectKernel(notebook);
    try {
      await vscode.commands.executeCommand("notebook.cell.execute", {
        ranges: [{ start: 0, end: 2 }],
        document: uri,
      });
      await waitUntil(() => outputText(cell).includes("started in A"));
      await selectKernel(notebook, "other");
    } finally {
      await fs.writeFile(release, "");
    }
    // The dependent touches the file after the blocked cell has finished in A.
    await waitUntil(() => existsSync(path.join(directory, "done")));
    // Give the new controller time to process the completion from the original kernel.
    await delay(1000);
    assert.doesNotMatch(outputText(cell), /finished in A/);
    assert.notEqual(cell.executionSummary?.success, true);
    await selectKernel(notebook);
    await waitUntil(
      () =>
        cell.executionSummary?.success === true &&
        outputText(cell).includes("finished in A"),
    );
  });

  test("changing the picker away and back without running preserves the Python process", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    const pidCell =
      "\n@app.cell\ndef _():\n    import os as _os\n    print(_os.getpid())\n    return\n";
    await fs.writeFile(
      uri.fsPath,
      "import marimo\napp = marimo.App()\n" + pidCell + pidCell,
    );
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    const [before, after] = notebook.getCells();
    await selectKernel(notebook);
    assert.equal(await runCell(before), true);
    const pid = outputText(before).trim();
    assert.match(pid, /^\d+$/);
    await selectKernel(notebook, "other");
    await selectKernel(notebook);
    assert.equal(await runCell(after), true);
    assert.equal(outputText(after).trim(), pid);
  });

  test("runs unsaved code, ends failed executions, and keeps previews on unexecuted cells", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    const source = [
      "import marimo",
      "app = marimo.App()",
      "",
      "with app.setup:",
      "    import math",
      "",
      "@app.cell",
      "def _():",
      "    math.sqrt(4)",
      "    return",
      "",
    ].join("\n");
    await fs.writeFile(uri.fsPath, source);
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    await selectKernel(notebook);
    assert.equal(notebook.cellAt(0).metadata.id, "setup");
    const cell = notebook.cellAt(1);
    const preview = new vscode.NotebookCellData(
      vscode.NotebookCellKind.Code,
      "unused = 1",
      "mo-python",
    );
    preview.outputs = [
      new vscode.NotebookCellOutput([
        vscode.NotebookCellOutputItem.text("stored preview"),
      ]),
    ];
    const insert = new vscode.WorkspaceEdit();
    insert.set(uri, [vscode.NotebookEdit.insertCells(2, [preview])]);
    assert.ok(await vscode.workspace.applyEdit(insert));

    /**
     * Replaces the existing cell's source in the editor.
     *
     * @param {string} code
     */
    async function edit(code) {
      const change = new vscode.WorkspaceEdit();
      change.replace(
        cell.document.uri,
        new vscode.Range(
          cell.document.positionAt(0),
          cell.document.positionAt(cell.document.getText().length),
        ),
        code,
      );
      assert.ok(await vscode.workspace.applyEdit(change));
      assert.equal(notebook.cellAt(1), cell);
    }
    await edit("print('stdout marker')\nmath.sqrt(81)");
    assert.equal(await runCell(cell), true, outputText(cell));
    assert.match(outputText(cell), /stdout marker[\s\S]*9/);
    assert.equal(
      Buffer.from(notebook.cellAt(2).outputs[0].items[0].data).toString(),
      "stored preview",
    );
    // The same source can run again without another edit.
    assert.equal(await runCell(cell), true);
    await edit("raise ValueError('error marker')");
    assert.equal(await runCell(cell), false, outputText(cell));
    const errors = cell.outputs.filter((output) =>
      output.items.some((item) =>
        Buffer.from(item.data).toString().includes("error marker"),
      ),
    );
    assert.equal(
      errors.length,
      1,
      `Expected one traceback, saw ${cell.outputs.flatMap((o) => o.items.map((i) => i.mime)).join(", ")}`,
    );
    await edit("answer = 42");
    assert.equal(await runCell(cell), true, outputText(cell));
    assert.equal(cell.outputs.length, 0);
    assert.equal(await fs.readFile(uri.fsPath, "utf8"), source);
  });

  test("a newly inserted cell does not inherit a deleted cell's result", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    await fs.writeFile(
      uri.fsPath,
      [
        "import marimo",
        "app = marimo.App()",
        "",
        "@app.cell",
        "def _():",
        "    print('old result')",
        "    return",
        "",
        "@app.cell",
        "def _():",
        "    print('survivor')",
        "    return",
        "",
      ].join("\n"),
    );
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    await selectKernel(notebook);
    const [old, survivor] = notebook.getCells();
    assert.equal(await runCell(old), true);
    assert.match(outputText(old), /old result/);

    const replacement = new vscode.NotebookCellData(
      vscode.NotebookCellKind.Code,
      "print('new cell')",
      "mo-python",
    );
    const edit = new vscode.WorkspaceEdit();
    edit.set(uri, [
      vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(0, 1), [
        replacement,
      ]),
    ]);
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.equal(await runCell(survivor), true);
    assert.equal(notebook.cellAt(0).outputs.length, 0);
    assert.equal(notebook.cellAt(0).executionSummary?.success, undefined);
  });

  test("ignores cached outputs and rebinds live results after a file reload", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    /**
     * Builds a marimo file with one cell per body.
     *
     * @param {string[]} bodies
     */
    function source(bodies) {
      return [
        "import marimo",
        "app = marimo.App()",
        ...bodies.map(
          (body) => "\n@app.cell\ndef _():\n    " + body + "\n    return",
        ),
        "",
      ].join("\n");
    }
    await fs.writeFile(uri.fsPath, source(["print(101)", "print(202)"]));
    await promisify(execFile)(
      "uv",
      [
        "run",
        "--no-sync",
        "marimo",
        "export",
        "session",
        "--no-sandbox",
        uri.fsPath,
      ],
      { cwd: path.resolve(__dirname, "../../..") },
    );
    const notebook = await vscode.workspace.openNotebookDocument(uri);
    await selectKernel(notebook);
    const first = notebook.cellAt(0);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      first.document.uri,
      new vscode.Range(
        first.document.positionAt(0),
        first.document.positionAt(first.document.getText().length),
      ),
      "print(303)",
    );
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.equal(await runCell(notebook.cellAt(1)), true);
    assert.equal(first.outputs.length, 0);
    assert.equal(await runCell(first), true);
    assert.match(outputText(first), /303/);
    assert.ok(await notebook.save());

    using listeners = new DisposableStack();
    const reloaded = new Promise((resolve) => {
      const sub = vscode.workspace.onDidChangeNotebookDocument((event) => {
        if (event.notebook === notebook && notebook.cellCount === 3)
          resolve(undefined);
      });
      listeners.defer(() => sub.dispose());
    });
    await fs.writeFile(
      uri.fsPath,
      source(["print(404)", "print(303)", "print(202)"]),
    );
    await reloaded;
    assert.equal(await runCell(notebook.cellAt(0)), true);
    assert.match(outputText(notebook.cellAt(0)), /404/);
    assert.match(outputText(notebook.cellAt(1)), /303/);
    assert.match(outputText(notebook.cellAt(2)), /202/);
  });
});
