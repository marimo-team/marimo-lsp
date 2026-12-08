const { defineConfig } = require("@vscode/test-cli");
const NodePath = require("node:path");

const NodeFs = require("node:fs");

NodeFs.mkdirSync(NodePath.join(__dirname, ".vscode-test"), { recursive: true });

const userDataDir = NodeFs.mkdtempSync(
  NodePath.join(__dirname, ".vscode-test", "user-data-"),
);

module.exports = defineConfig([
  {
    label: "extension",
    files: "tests/vscode/*.test.cjs",
    version: "insiders",
    workspaceFolder: "./tests/fixtures/sampleWorkspace",
    launchArgs: [`--user-data-dir=${userDataDir}`],
    installExtensions: ["ms-python.python"],
    mocha: {
      ui: "tdd",
      timeout: 30_000,
      require: ["./tests/vscode/setup.cjs"],
    },
  },
]);
