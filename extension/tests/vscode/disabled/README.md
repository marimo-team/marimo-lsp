# Parked extension-host suites

These are the extension-host suites from before the rebuild, copied unchanged
from `main`. They describe user-facing behavior the rebuild has to keep, but
they drive the old extension, so they are parked here: the runner's
`tests/vscode/*.test.cjs` glob does not reach them, and lint and type checks
skip this folder.

To bring a suite back, move it up to `tests/vscode/` and adapt it to the
current extension. The behavior it asserts is the part to keep. The way it
gets there (command ids, controller ids, the kernels API) may not exist
anymore. Bring back `helpers.cjs`, and `setup.cjs` as the runner's root hook,
with the first suite that needs them, along with whatever dev dependencies
they require (`tinyspy`, `@playwright/test`).

| Suite                  | Behavior                                                                  | Old surface it uses                                |
| ---------------------- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| `harness`              | open, run, edit, run again                                                | Python controller                                  |
| `output-reconcile`     | re-runs replace outputs instead of stacking them                          | Python controller                                  |
| `external-edit`        | outputs and cell dependencies survive edits made outside VS Code          | `marimo.runStale`                                  |
| `metadata-dirty`       | runtime metadata leaves the document clean, persisted metadata dirties it | serializer metadata                                |
| `saved-session-output` | saved outputs restore without a kernel and write a sidecar marimo accepts | `marimo.restartKernel`, `__marimo__` session files |
| `command-context`      | cell status-bar commands receive their cell                               | `marimo.runStale`                                  |
| `code-mode`            | code run through the API replays into the notebook                        | `experimental.kernels` API                         |
| `diagnostics`          | multiple-definition and runtime errors show as diagnostics                | language server                                    |
| `renderer`             | interactive outputs render and respond in the webview                     | renderer, Playwright                               |
