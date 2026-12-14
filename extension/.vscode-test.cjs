const { defineConfig } = require("@vscode/test-cli");
const NodePath = require("node:path");

const NodeFs = require("node:fs");

NodeFs.mkdirSync(NodePath.join(__dirname, ".vscode-test"), { recursive: true });

const userDataDir = NodeFs.mkdtempSync(
  NodePath.join(__dirname, ".vscode-test", "user-data-"),
);

const tests = defineConfig([
  {
    label: "extension",
    files: "tests/vscode/*.test.cjs",
    version: "insiders",
    // Discover the same .venv that runs the process-backed host tests.
    workspaceFolder: "..",
    // Let Electron choose a port. The renderer test reads it from this profile.
    launchArgs: [`--user-data-dir=${userDataDir}`, "--remote-debugging-port=0"],
    env: { MARIMO_TEST_USER_DATA_DIR: userDataDir },
    installExtensions: [
      "ms-python.python",
      "ms-python.vscode-python-envs",
      "ms-python.debugpy",
      "charliermarsh.ruff",
      "astral-sh.ty",
    ],
    mocha: {
      ui: "tdd",
      timeout: 30_000,
    },
  },
]);

const coverage = process.env.MARIMO_TEST_COVERAGE;
if (coverage) {
  const [test] = tests;
  test.mocha.require = [require.resolve("./scripts/vscode-coverage.mjs")];
  test.env.MARIMO_TEST_COVERAGE = NodePath.resolve(coverage);
  module.exports = import("./scripts/build-extension.mjs").then(
    async ({ buildForCoverage }) => {
      test.extensionDevelopmentPath = await buildForCoverage();
      return tests;
    },
  );
} else {
  module.exports = tests;
}
