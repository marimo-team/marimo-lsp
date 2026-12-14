// @ts-check
/** Give each editor test a disposable copy of a notebook written by marimo. */
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vscode = require("vscode");

function createTestContext() {
  const stack = new AsyncDisposableStack();

  async function writeTempFile(fixture = "canonical.txt") {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "marimo-it-"));
    // The kernel can finish writing __marimo__/session during cleanup.
    stack.defer(() =>
      fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }),
    );
    const file = path.join(dir, "notebook.py");
    await fs.copyFile(
      path.join(__dirname, "../fixtures/notebooks", fixture),
      file,
    );
    return vscode.Uri.file(file);
  }

  return {
    writeTempFile,
    async writeAndOpenNotebook() {
      const uri = await writeTempFile();
      const notebook = await vscode.workspace.openNotebookDocument(uri);
      assert.equal(notebook.notebookType, "marimo-notebook");
      return notebook;
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

module.exports = { createTestContext };
