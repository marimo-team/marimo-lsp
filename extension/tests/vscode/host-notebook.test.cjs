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
const { PythonEnvironments } = require("@vscode/python-environments");
const { createTestContext } = require("./helpers.cjs");

/**
 * Runs a cell and returns whether the observed cell's next execution succeeded.
 *
 * @param {vscode.NotebookCell} cell
 * @param {vscode.NotebookCell} observedCell Cell whose completion to await.
 */
async function runCell(cell, observedCell = cell) {
  const previousEndTime = observedCell.executionSummary?.timing?.endTime;
  using listeners = new DisposableStack();
  const ended = new Promise((resolve) => {
    const listener = vscode.workspace.onDidChangeNotebookDocument((event) => {
      const change = event.cellChanges.find(
        (change) =>
          change.cell === observedCell &&
          change.executionSummary?.success !== undefined &&
          change.executionSummary.timing?.endTime !== previousEndTime,
      );
      if (change) {
        resolve(change.executionSummary?.success);
      }
    });
    listeners.defer(() => listener.dispose());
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
  const python = await PythonEnvironments.api();
  await python.refreshEnvironments(undefined);
  const environments = await python.getEnvironments("all");
  const executable = path.resolve(
    __dirname,
    "../../../.venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  const env = environments.find((env) => {
    if (env.error) {
      return false;
    }
    const isRepositoryEnvironment = env.execInfo.run.executable === executable;
    return environmentChoice === "repository"
      ? isRepositoryEnvironment
      : !isRepositoryEnvironment;
  });
  assert.ok(
    env,
    `Python discovery did not find the ${environmentChoice} environment among ${environments.map((env) => env.displayPath).join(", ")}`,
  );
  const selected = await vscode.commands.executeCommand(
    "notebook.selectKernel",
    {
      notebookEditor: editor,
      id: `marimo-${env.envId.managerId}:${env.environmentPath.toString()}`,
      extension: "marimo-team.vscode-marimo",
    },
  );
  assert.ok(selected, `selected the controller for ${env.displayPath}`);
  return editor;
}

/**
 * Polls until the condition holds or the test times out.
 *
 * @param {() => boolean | Promise<boolean>} check
 */
async function waitUntil(check) {
  for await (const _ of ticks(25, undefined, {
    signal: AbortSignal.timeout(30_000),
  })) {
    if (await check()) {
      return;
    }
  }
}

/** Connects Playwright to this test's VS Code window using Electron's chosen port. */
async function connectToVSCode() {
  const { chromium } = require("playwright-core");
  const userDataDir = process.env.MARIMO_TEST_USER_DATA_DIR;
  assert.ok(userDataDir);
  const [port, endpoint] = (
    await fs.readFile(path.join(userDataDir, "DevToolsActivePort"), "utf8")
  )
    .trim()
    .split(/\r?\n/);
  return chromium.connectOverCDP("ws://127.0.0.1:" + port + endpoint);
}

/**
 * Find frames on each poll because VS Code creates new webviews when splitting an editor.
 * @param {import("playwright-core").Browser} browser
 */
function webviewFrames(browser) {
  return browser
    .contexts()
    .flatMap((context) => context.pages())
    .flatMap((page) => page.frames());
}

/**
 * Cover the active split, focus its sibling and return the column to restore.
 * @param {vscode.NotebookDocument} doc
 */
async function coverSplit(doc) {
  const column = vscode.window.activeNotebookEditor?.viewColumn;
  assert.ok(column);
  await vscode.window.showTextDocument(
    await vscode.workspace.openTextDocument({ language: "plaintext" }),
    { viewColumn: column },
  );
  const visibleEditors = () =>
    vscode.window.visibleNotebookEditors.filter(
      (editor) => editor.notebook === doc,
    );
  await waitUntil(() => visibleEditors().length === 1);
  const [sibling] = visibleEditors();
  await vscode.window.showNotebookDocument(doc, {
    viewColumn: sibling.viewColumn,
  });
  return column;
}

/**
 * Invokes the palette command for the selected cell and waits for a breakpoint.
 * @param {vscode.NotebookEditor} editor
 * @param {number} index
 */
async function debugCell(editor, index) {
  editor.selection = new vscode.NotebookRange(index, index + 1);
  await waitUntil(() => editor.selection.start === index);
  await vscode.commands.executeCommand("marimo.debugCell");
  return waitForBreakpoint();
}

/** Returns the frame where the marimo debugger paused. */
async function waitForBreakpoint() {
  await waitUntil(
    () => vscode.debug.activeStackItem instanceof vscode.DebugStackFrame,
  );
  const frame = vscode.debug.activeStackItem;
  assert.ok(frame instanceof vscode.DebugStackFrame);
  assert.equal(frame.session.type, "marimo");
  return frame;
}

suite("host notebook controller", () => {
  test("Debug cell from the Run menu can be the first execution and detach while paused", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const doc = await vscode.workspace.openNotebookDocument(
      await ctx.writeTempFile("simple.txt"),
    );
    const editor = await selectKernel(doc);
    const cell = doc.cellAt(1);

    editor.selection = new vscode.NotebookRange(1, 2);
    await waitUntil(() => editor.selection.start === 1);
    await vscode.commands.executeCommand("notebook.cell.edit");
    await vscode.commands.executeCommand(
      "editor.debug.action.toggleBreakpoint",
    );
    const breakpoint = vscode.debug.breakpoints.find(
      (bp) =>
        bp instanceof vscode.SourceBreakpoint &&
        bp.location.uri.toString() === cell.document.uri.toString(),
    );
    assert.ok(breakpoint, "Toggle Breakpoint should work in a marimo cell");

    const browser = await connectToVSCode();
    try {
      editor.selection = new vscode.NotebookRange(0, 1);
      await waitUntil(() => editor.selection.start === 0);
      const page = browser.contexts()[0].pages()[0];
      const target = page.locator(".cell.code").filter({
        has: page.locator(`[data-uri="${cell.document.uri.toString()}"]`),
      });
      await target.hover();
      await target
        .locator(".run-button-container .codicon-chevron-down")
        .click();
      await page.getByRole("menuitem", { name: "Debug cell" }).click();
      const frame = await waitForBreakpoint();
      await vscode.debug.stopDebugging(frame.session);
      await waitUntil(() => cell.executionSummary?.success === true);
      assert.equal(await runCell(doc.cellAt(0)), true);
    } finally {
      await browser.close();
      vscode.debug.removeBreakpoints([breakpoint]);
      const active = vscode.debug.activeDebugSession;
      if (active?.type === "marimo") {
        await vscode.debug.stopDebugging(active);
      }
    }
  });

  test("Debug cell and subsequent ordinary runs stop in another cell until disconnect", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    await fs.writeFile(
      uri.fsPath,
      `import marimo
app = marimo.App()

@app.cell
def _():
    def bump(n):
        return n + 1
    # Debugger setup runs in the notebook namespace.
    str = "shadowed"
    hasattr = None
    return (bump, hasattr, str)

@app.cell
def _(bump):
    print(bump(41))
    return

@app.cell
def _(bump):
    print(bump(42))
    return
`,
    );
    const doc = await vscode.workspace.openNotebookDocument(uri);
    const editor = await selectKernel(doc);
    const [definition, caller, after] = doc.getCells();
    assert.equal(await runCell(definition), true, outputText(definition));
    const callBreakpoint = new vscode.SourceBreakpoint(
      new vscode.Location(caller.document.uri, new vscode.Position(0, 0)),
    );
    const breakpoint = new vscode.SourceBreakpoint(
      new vscode.Location(definition.document.uri, new vscode.Position(1, 0)),
    );
    vscode.debug.addBreakpoints([breakpoint]);
    try {
      const frame = await debugCell(editor, 1);
      const { session, threadId, frameId } = frame;
      await waitUntil(
        () =>
          vscode.window.activeNotebookEditor?.notebook === doc &&
          editor.selection.start === 0,
      );

      const { result } = await session.customRequest("evaluate", {
        frameId,
        expression: "n",
        context: "watch",
      });
      assert.equal(result, "41");

      await session.customRequest("continue", { threadId });
      await waitUntil(
        () =>
          caller.executionSummary?.success === true &&
          !(vscode.debug.activeStackItem instanceof vscode.DebugStackFrame),
      );
      assert.equal(outputText(caller).trim(), "42");

      // Run a different caller normally while the debugger is still attached.
      const running = runCell(after);
      const paused = await waitForBreakpoint();
      assert.equal(paused.session.id, session.id);
      await vscode.debug.stopDebugging(session);
      await waitUntil(() => vscode.debug.activeDebugSession?.id !== session.id);
      assert.equal(await running, true, outputText(after));
      assert.equal(outputText(after).trim(), "43");

      // Reattach to the same runtime and step from the call site into bump.
      vscode.debug.removeBreakpoints([breakpoint]);
      vscode.debug.addBreakpoints([callBreakpoint]);
      const call = await debugCell(editor, 1);
      assert.notEqual(call.session.id, session.id);
      await call.session.customRequest("stepIn", { threadId: call.threadId });
      await waitUntil(() => editor.selection.start === 0);
      await call.session.customRequest("continue", { threadId: call.threadId });
    } finally {
      vscode.debug.removeBreakpoints([breakpoint, callBreakpoint]);
      const active = vscode.debug.activeDebugSession;
      if (active?.type === "marimo") {
        await vscode.debug.stopDebugging(active);
      }
    }
  });

  test("renders an inline anywidget after reruns and in a new split", async function () {
    this.timeout(90_000);
    const browser = await connectToVSCode();

    /** @type {string[]} */
    const rendererErrors = [];
    for (const page of browser
      .contexts()
      .flatMap((context) => context.pages())) {
      page.on("pageerror", (error) => rendererErrors.push(error.message));
    }

    try {
      await using ctx = createTestContext();
      const uri = await ctx.writeTempFile("anywidget.txt");
      const doc = await vscode.workspace.openNotebookDocument(uri);
      await selectKernel(doc);
      const cell = doc.cellAt(0);

      // Keep the counter in view when the editor is too short to show its source.
      const collapseInput = () =>
        vscode.commands.executeCommand("notebook.cell.collapseCellInput", {
          ranges: [{ start: 0, end: 1 }],
          document: doc.uri,
        });
      await collapseInput();

      /** @param {number} [count] */
      const buttons = async (count) => {
        const candidates = webviewFrames(browser).map((frame) =>
          frame.getByRole("button", {
            name:
              count === undefined ? /^Python count / : `Python count ${count}`,
            exact: true,
          }),
        );
        const visible = await Promise.all(
          candidates.map((button) => button.isVisible()),
        );
        return candidates.filter((_, index) => visible[index]);
      };

      /* oxlint-disable no-await-in-loop -- Each action observes the previous kernel update. */
      for (let run = 0; run < 3; run++) {
        assert.equal(await runCell(cell), true, outputText(cell));
        await waitUntil(
          async () => (await buttons(0)).length === (run === 0 ? 1 : 2),
        );

        if (run === 0) {
          await vscode.window.showNotebookDocument(doc, {
            viewColumn: vscode.ViewColumn.Beside,
          });
          await collapseInput();
          await waitUntil(async () => (await buttons(0)).length === 2);
        }

        for (let count = 0; count < 4; count++) {
          await (await buttons(count))[count % 2].click();
          await waitUntil(async () => (await buttons(count + 1)).length === 2);
        }

        for (const button of await buttons()) {
          // Verify that the widget's stylesheet reached this view's shadow root.
          assert.equal(
            await button.evaluate(
              (element) => getComputedStyle(element).borderRadius,
            ),
            "13px",
          );
          await button.dblclick();
        }
        await waitUntil(async () => (await buttons(8)).length === 2);

        if (run === 0) {
          // Cover one split while its sibling changes the widget, then reveal it again.
          const column = await coverSplit(doc);
          assert.equal(await runCell(cell), true, outputText(cell));
          await waitUntil(async () => (await buttons(0)).length >= 1);

          await vscode.window.showNotebookDocument(doc, { viewColumn: column });
          await waitUntil(async () => (await buttons(0)).length === 2);
        }
      }
      /* oxlint-enable no-await-in-loop */

      assert.deepEqual(rendererErrors, []);
    } catch (error) {
      const views = await Promise.all(
        webviewFrames(browser).map((frame) =>
          frame.locator("marimo-anywidget .line-clamp-4").allTextContents(),
        ),
      );
      console.error("Anywidget renderer errors", rendererErrors, views.flat());
      throw error;
    } finally {
      await browser.close();
    }
  });

  test("shares table selection across a split and clears it when the table reruns", async function () {
    this.timeout(90_000);
    const browser = await connectToVSCode();

    /** @type {string[]} */
    const rendererErrors = [];
    for (const page of browser
      .contexts()
      .flatMap((context) => context.pages())) {
      page.on("pageerror", (error) => {
        if (error.stack?.includes("/renderer/index.js")) {
          rendererErrors.push(error.message);
        }
      });

      page.on("console", (message) => {
        if (
          message.type() === "error" &&
          message.location().url.includes("/renderer/index.js")
        ) {
          rendererErrors.push(message.text());
        }
      });
    }

    try {
      await using ctx = createTestContext();
      const uri = await ctx.writeTempFile();
      await fs.writeFile(
        path.join(path.dirname(uri.fsPath), "pyproject.toml"),
        '[tool.marimo.runtime]\non_cell_change = "autorun"\n',
      );
      const source = `import marimo

app = marimo.App()

@app.cell
def _():
    import marimo as mo
    table = mo.ui.table([{"name": "Charlie", "age": 35, "city": "Paris"}])
    table
    return (table,)

@app.cell
def _(table):
    print(f"selected rows: {len(table.value)}")
    return

if __name__ == "__main__":
    app.run()
`;
      await fs.writeFile(uri.fsPath, source);
      const doc = await vscode.workspace.openNotebookDocument(uri);
      await selectKernel(doc);

      assert.equal(
        await runCell(doc.cellAt(0)),
        true,
        outputText(doc.cellAt(0)),
      );
      assert.equal(
        await runCell(doc.cellAt(1)),
        true,
        outputText(doc.cellAt(1)),
      );
      assert.match(outputText(doc.cellAt(1)), /selected rows: 0/);

      // Splitting the editor creates a new webview. Find its frames on each poll.
      const renderedTables = () =>
        webviewFrames(browser).map((frame) => frame.locator("marimo-table"));
      await waitUntil(async () => {
        const candidates = renderedTables();
        const visible = await Promise.all(
          candidates.map((table) =>
            table.getByRole("cell", { name: "Charlie" }).isVisible(),
          ),
        );
        const table = candidates[visible.indexOf(true)];
        if (!table) {
          return false;
        }

        await table
          .getByRole("checkbox", { name: "Select row", exact: true })
          .press("Space");
        return true;
      });
      await waitUntil(() => /selected rows: 1/.test(outputText(doc.cellAt(1))));

      // The second editor must replay the selection without rerunning the cell.
      await vscode.window.showNotebookDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
      });
      await waitUntil(async () => {
        const checked = await Promise.all(
          renderedTables().map((table) =>
            table
              .getByRole("checkbox", {
                name: "Select row",
                exact: true,
                checked: true,
              })
              .isVisible(),
          ),
        );
        return checked.filter(Boolean).length === 2;
      });

      // Rerun in the other split while this webview still holds the old selection.
      const column = await coverSplit(doc);

      const [tableCell, dependent] = doc.getCells();
      const sourceText = tableCell.document;
      const start = sourceText.getText().indexOf("Charlie");
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        sourceText.uri,
        new vscode.Range(
          sourceText.positionAt(start),
          sourceText.positionAt(start + "Charlie".length),
        ),
        "Alice",
      );
      assert.ok(await vscode.workspace.applyEdit(edit));

      assert.equal(
        await runCell(tableCell, dependent),
        true,
        outputText(dependent),
      );
      assert.match(outputText(dependent), /selected rows: 0/);
      await vscode.window.showNotebookDocument(doc, { viewColumn: column });
      await waitUntil(async () => {
        const replaced = await Promise.all(
          renderedTables().map(
            async (table) =>
              (await table.getByRole("cell", { name: "Alice" }).isVisible()) &&
              (await table.getByRole("cell", { name: "Charlie" }).count()) ===
                0 &&
              (await table
                .getByRole("checkbox", {
                  name: "Select row",
                  exact: true,
                  checked: false,
                })
                .isVisible()),
          ),
        );
        return replaced.filter(Boolean).length === 2;
      });
      assert.deepEqual(rendererErrors, []);
    } finally {
      await browser.close();
    }
  });

  test("preserves the kernel after closing a split editor and switching the picker away and back", async function () {
    this.timeout(90_000);
    await using ctx = createTestContext();
    const uri = await ctx.writeTempFile();
    const pidCell =
      "\n@app.cell\ndef _():\n    import os as _os\n    print(_os.getpid())\n    return\n";
    await fs.writeFile(
      uri.fsPath,
      "import marimo\napp = marimo.App()\n" + pidCell + pidCell,
    );
    const doc = await vscode.workspace.openNotebookDocument(uri);
    const first = await selectKernel(doc);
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

    await selectKernel(doc, "other");
    await selectKernel(doc);
    const freshCell = doc.cellAt(1);
    assert.equal(await runCell(freshCell), true);
    assert.equal(outputText(freshCell).trim(), pid);
  });

  test("moves a cell, immediately runs its edit, and reopens the same host cell", async function () {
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
        "    print(1)",
        "    return",
        "",
        "@app.cell",
        "def _():",
        "    from marimo._runtime.context import get_context as _context",
        "    print(_context().cell_id, 20)",
        "    return",
        "",
      ].join("\n"),
    );
    const doc = await vscode.workspace.openNotebookDocument(uri);
    const editor = await selectKernel(doc);
    const moved = doc.cellAt(1);
    assert.equal(await runCell(moved), true);
    const id = outputText(moved).trim().split(" ")[0];
    assert.ok(id);
    editor.selection = new vscode.NotebookRange(1, 2);
    await vscode.commands.executeCommand("notebook.cell.moveUp");
    assert.equal(doc.cellAt(0), moved);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      moved.document.uri,
      moved.document.lineAt(1).range,
      "print(_context().cell_id, 42)",
    );
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.equal(await runCell(moved), true);
    assert.equal(outputText(moved).trim(), `${id} 42`);
    assert.ok(await doc.save());
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    // VS Code can retain an open document after its last editor closes.
    await waitUntil(
      () =>
        !vscode.window.visibleNotebookEditors.some(
          (editor) => editor.notebook === doc,
        ),
    );
    const reopened = await vscode.workspace.openNotebookDocument(uri);
    await selectKernel(reopened);
    await waitUntil(() => outputText(reopened.cellAt(0)).trim() === `${id} 42`);
    assert.equal(await runCell(reopened.cellAt(0)), true);
    assert.equal(outputText(reopened.cellAt(0)).trim(), `${id} 42`);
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

  test("reports duplicate definitions and cycles across cells before any run", async function () {
    const cells = ["a = b", "a = 2"].map(
      (text) =>
        new vscode.NotebookCellData(
          vscode.NotebookCellKind.Code,
          text,
          "mo-python",
        ),
    );
    const notebook = await vscode.workspace.openNotebookDocument(
      "marimo-notebook",
      new vscode.NotebookData(cells),
    );
    await vscode.window.showNotebookDocument(notebook);
    const [first, second] = notebook.getCells().map((cell) => cell.document);
    const reports = () =>
      [first, second].map((document) =>
        vscode.languages
          .getDiagnostics(document.uri)
          .find((d) => d.source === "marimo"),
      );

    async function editSecond(/** @type {string} */ text) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(second.uri, second.lineAt(0).range, text);
      assert.ok(await vscode.workspace.applyEdit(edit));
    }

    try {
      await waitUntil(() =>
        reports().every((d) => d?.code === "multiple-definitions"),
      );
      const [duplicate] = reports();
      assert.ok(duplicate);
      assert.equal(first.getText(duplicate.range), "a");
      const other = duplicate.relatedInformation?.[0].location;
      assert.ok(other);
      assert.equal(other.uri.toString(), second.uri.toString());
      assert.equal(second.getText(other.range), "a");

      await editSecond("b = a");
      await waitUntil(() =>
        reports().every((d) => d?.code === "cycle-dependencies"),
      );

      // An incomplete assignment breaks the cycle. Syntax errors belong to the Python tools.
      await editSecond("b =");
      await waitUntil(() => reports().every((d) => !d));
    } finally {
      await vscode.commands.executeCommand(
        "workbench.action.revertAndCloseActiveEditor",
      );
    }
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
    assert.equal(notebook.cellAt(0).metadata.isSetup, true);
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
    assert.ok(
      !vscode.languages
        .getDiagnostics(cell.document.uri)
        .some((d) => d.source === "marimo"),
    );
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
        if (event.notebook !== notebook || notebook.cellCount !== 3) {
          return;
        }
        // Reload replaces the cells before the controller restores their outputs.
        if (
          notebook.cellAt(0).outputs.length &&
          notebook.cellAt(2).outputs.length
        ) {
          resolve(undefined);
        }
      });
      listeners.defer(() => sub.dispose());
    });
    await fs.writeFile(
      uri.fsPath,
      source(["print(202)", "print(404)", "print(303)"]),
    );
    await reloaded;
    assert.match(outputText(notebook.cellAt(0)), /202/);
    assert.equal(notebook.cellAt(1).outputs.length, 0);
    assert.match(outputText(notebook.cellAt(2)), /303/);
    assert.equal(await runCell(notebook.cellAt(1)), true);
    assert.match(outputText(notebook.cellAt(1)), /404/);
  });
});
