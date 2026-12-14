const { defineConfig } = require("@vscode/test-cli");
const NodePath = require("node:path");

const NodeFs = require("node:fs");

NodeFs.mkdirSync(NodePath.join(__dirname, ".vscode-test"), { recursive: true });

const userDataDir = NodeFs.mkdtempSync(
  NodePath.join(__dirname, ".vscode-test", "user-data-"),
);

// Keep the test host's recursive watcher out of dependency trees and its own profile.
NodeFs.mkdirSync(NodePath.join(userDataDir, "User"));
NodeFs.writeFileSync(
  NodePath.join(userDataDir, "User", "settings.json"),
  JSON.stringify({
    "files.watcherExclude": {
      "**/.cache/**": true,
      "**/.venv/**": true,
      "**/.vscode-test/**": true,
      "**/node_modules/**": true,
    },
  }),
);

// Let the workspace watcher discover the project on its initial scan. On
// Linux, creating a directory and immediately editing its files can lose events.
const ruffProject = NodeFs.mkdtempSync(
  NodePath.join(__dirname, "..", "ruff-test-"),
);
process.on("exit", () =>
  NodeFs.rmSync(ruffProject, { recursive: true, force: true }),
);
NodeFs.writeFileSync(
  NodePath.join(ruffProject, "ruff.toml"),
  '[lint]\nselect = ["F821"]\n',
);

module.exports = defineConfig([
  {
    label: "extension",
    files: "tests/vscode/*.test.cjs",
    version: "insiders",
    // Discover the same .venv that runs the process-backed host tests.
    workspaceFolder: "..",
    // Let Electron choose a port. The renderer test reads it from this profile.
    launchArgs: [`--user-data-dir=${userDataDir}`, "--remote-debugging-port=0"],
    env: {
      MARIMO_TEST_USER_DATA_DIR: userDataDir,
      MARIMO_TEST_RUFF_PROJECT: ruffProject,
    },
    installExtensions: [
      "ms-python.python",
      "ms-python.vscode-python-envs",
      "ms-python.debugpy",
      "charliermarsh.ruff",
    ],
    mocha: {
      ui: "tdd",
      timeout: 30_000,
    },
  },
]);
