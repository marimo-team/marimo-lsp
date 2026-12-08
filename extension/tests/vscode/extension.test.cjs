// @ts-check
/// <reference types="mocha" />

const NodeAssert = require("node:assert");
const vscode = require("vscode");

function getExtension() {
  const ext = vscode.extensions.getExtension("marimo-team.vscode-marimo");
  NodeAssert.ok(ext, "Extension should be found");
  return ext;
}

suite("extension", () => {
  test("activates and registers its commands", async () => {
    const extension = getExtension();
    await extension.activate();
    NodeAssert.strictEqual(extension.isActive, true);
    const commands = await vscode.commands.getCommands(true);
    for (const { command } of extension.packageJSON.contributes.commands) {
      NodeAssert.ok(commands.includes(command), `${command} is registered`);
    }
  });
});
