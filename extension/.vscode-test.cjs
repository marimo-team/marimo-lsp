const NodeFs = require("node:fs");
const NodePath = require("node:path");

const VsCodeTest = require("@vscode/test-cli");

NodeFs.mkdirSync(NodePath.join(__dirname, ".vscode-test"), { recursive: true });

/**
 * Creates a VS Code test profile with one active type checker.
 *
 * VS Code combines results from all registered providers. Disable the other
 * checker even if a previous run installed it.
 *
 * @param {"ty" | "Pyrefly"} checker The source name on the checker's diagnostics.
 */
function makeProfile(checker) {
  const usePyrefly = checker === "Pyrefly";
  const userDataDir = NodeFs.mkdtempSync(
    NodePath.join(__dirname, ".vscode-test", "user-data-"),
  );
  return {
    label: usePyrefly ? "pyrefly" : "extension",
    files: usePyrefly
      ? "tests/vscode/type-checker.test.cjs"
      : "tests/vscode/*.test.cjs",
    version: "insiders",
    // Open the repository root so Python discovery finds its .venv.
    workspaceFolder: "..",
    launchArgs: [
      `--user-data-dir=${userDataDir}`,
      // Renderer tests read the port that Electron writes to this profile.
      "--remote-debugging-port=0",
      `--disable-extension=${usePyrefly ? "astral-sh.ty" : "meta.pyrefly"}`,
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
      usePyrefly ? "meta.pyrefly" : "astral-sh.ty",
    ],
    mocha: {
      ui: "tdd",
      timeout: 30_000,
    },
  };
}

const profiles = VsCodeTest.defineConfig([
  makeProfile("ty"),
  makeProfile("Pyrefly"),
]);
const coveragePath = process.env.MARIMO_TEST_COVERAGE;
if (coveragePath) {
  module.exports = import("./scripts/build-extension.mjs").then(
    async (Build) => {
      // Both hosts share one instrumented build and a fresh set of counters.
      const buildDir = await Build.buildForCoverage();
      const countersPath = NodePath.join(buildDir, "counters.json");
      const reportPath = NodePath.resolve(coveragePath);
      NodeFs.mkdirSync(NodePath.dirname(reportPath), { recursive: true });
      for (const profile of profiles) {
        profile.extensionDevelopmentPath = buildDir;
        profile.mocha.require = [
          require.resolve("./scripts/vscode-coverage.mjs"),
        ];
        profile.env.MARIMO_TEST_COVERAGE = reportPath;
        profile.env.MARIMO_TEST_COUNTERS = countersPath;
      }
      return profiles;
    },
  );
} else {
  module.exports = profiles;
}
