## Quick Start

1. Open this project in VS Code
2. Press `F5` to launch a new VS Code window with the extension loaded
3. Open a marimo notebook (or create a new one)

## Development

Repository development requires [uv](https://docs.astral.sh/uv/),
[pnpm](https://pnpm.io/), and [just](https://just.systems/).

**Quickstart**

```sh
cd marimo-lsp
just setup
code .
# Press `F5` in VS Code (or "Run and Debug" > "Run Extension" in the UI).
```

F5 sets `MARIMO_REPLAY_TY_PROMPT=1` to replay the missing-ty warning without
saving dismissals. Reload to repeat; remove the variable from
`.vscode/launch.json` to test normal persistence. ty and Pyrefly must be unavailable.

### Pre-commit Hooks

To install pre-commit hooks:

```sh
uvx pre-commit install
```

This will run linting and formatting checks automatically before each commit.

### Common Commands

This project uses [just](https://just.systems/) for common development tasks.
Run `just --list` to see all recipes, grouped into `lint`, `fix`, `test`,
`build`, and `setup`. Highlights:

| Command            | Action                                          |
| ------------------ | ----------------------------------------------- |
| `just lint`        | Lint + typecheck everything (py + ts)           |
| `just fix`         | Autofix + format everything (py + ts)           |
| `just test`        | Run all tests (`test-py` + `test-ts`)           |
| `just test-vscode` | VS Code extension integration tests (slow)      |
| `just build`       | Bundle the extension and its Pyodide host       |

Recipes that wrap pytest or vitest forward trailing args:

```sh
just test-py -v                    # pytest with verbose output
just test-py tests/test_foo.py     # specific test file
just test-ts --watch               # vitest in watch mode
```

`pnpm -C extension test:host [python]` runs the host outside VS Code: it serves
the Pyodide bundle on loopback, runs a cell in a kernel, and follows it over
HTTP. Run `pnpm -C extension build:wasm` first.

## Architecture

This repository contains Python under `src/marimo_lsp/`, which serves marimo's
host core from the extension's Pyodide bundle, and a TypeScript VS Code
extension under `extension/`. Start from these entry points when tracing the
current architecture:

- Python host: `src/marimo_lsp/wasm/host.py`
- VS Code extension: `extension/src/extension.ts`
- Effect layer composition: `extension/src/Main.ts`

Use the source tree to discover individual modules; their names and locations
change as the architecture evolves.

## Effect (Extension)

See the [extension Effect guide](docs/effect-guide.md).
