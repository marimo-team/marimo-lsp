const NodeFs = require("node:fs");
const NodePath = require("node:path");

const VsCodeTest = require("@vscode/test-cli");

NodeFs.mkdirSync(NodePath.join(__dirname, ".vscode-test"), { recursive: true });

// Run the same notebook test with one type checker at a time. VS Code combines
// results from every registered provider, including previously installed extensions.
function profile(checker) {
  const pyrefly = checker === "Pyrefly";
  const userDataDir = NodeFs.mkdtempSync(
    NodePath.join(__dirname, ".vscode-test", "user-data-"),
  );
  return {
    label: pyrefly ? "pyrefly" : "extension",
    files: pyrefly
      ? "tests/vscode/type-checker.test.cjs"
      : "tests/vscode/*.test.cjs",
    version: "insiders",
    // Discover the same .venv that runs the process-backed host tests.
    workspaceFolder: "..",
    launchArgs: [
      `--user-data-dir=${userDataDir}`,
      // The renderer test reads the port from this profile.
      "--remote-debugging-port=0",
      `--disable-extension=${pyrefly ? "astral-sh.ty" : "meta.pyrefly"}`,
    ],
    env: {
      MARIMO_TEST_USER_DATA_DIR: userDataDir,
      MARIMO_TEST_CHECKER: checker,
    },
    installExtensions: [
      "ms-python.python",
      "ms-python.vscode-python-envs",
      "ms-python.debugpy",
      "charliermarsh.ruff",
      pyrefly ? "meta.pyrefly" : "astral-sh.ty",
    ],
    mocha: {
      ui: "tdd",
      timeout: 30_000,
    },
  };
}

const tests = VsCodeTest.defineConfig([profile("ty"), profile("Pyrefly")]);
const coverage = process.env.MARIMO_TEST_COVERAGE;
if (coverage) {
  module.exports = import("./scripts/build-extension.mjs").then(
    async (Build) => {
      const directory = await Build.buildForCoverage();
      const output = NodePath.resolve(coverage);
      NodeFs.mkdirSync(NodePath.dirname(output), { recursive: true });
      for (const test of tests) {
        test.extensionDevelopmentPath = directory;
        test.mocha.require = [require.resolve("./scripts/vscode-coverage.mjs")];
        test.env.MARIMO_TEST_COVERAGE = output;
        test.env.MARIMO_TEST_COUNTERS = NodePath.join(
          directory,
          "counters.json",
        );
      }
      return tests;
    },
  );
} else {
  module.exports = tests;
}
