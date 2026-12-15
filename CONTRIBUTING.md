## Quick Start

1. Open this project in VS Code
2. Press `F5` to launch a new VS Code window with the extension loaded
3. Open a marimo notebook (or create a new one)

## Development

Repository development requires [uv](https://docs.astral.sh/uv/),
[pnpm](https://pnpm.io/), [just](https://just.systems/), and [rustup](https://rustup.rs/).
The extension and `packages/tools` share a pnpm workspace and lockfile.
Run `just setup` at the root to prepare the pinned marimo checkout, install
workspace dependencies, and set up the Rust toolchain for WebAssembly.
Turbo rebuilds the notebook tools as needed when you build or test the extension.
The upstream checkout in `.cache/marimo` keeps its own workspace.

**Quickstart**

```sh
cd marimo-lsp
just setup
code .
# Press `F5` in VS Code (or "Run and Debug" > "Run Extension" in the UI).
```

### Pre-commit Hooks

To install pre-commit hooks:

```sh
uvx pre-commit install
```

This will run linting and formatting checks automatically before each commit.

### VS Code commands

Edit [the command RPCs](extension/src/commands/Protocol.ts) to change a command
or its menus. Use the full VS Code command ID (e.g. `marimo.debugCell`) as
both the RPC tag and the handler key in `extension/src/binding/Commands.ts`.
Attach VS Code metadata with `rpc.pipe(Command.contribute(metadata))`.
It checks that the payload schema accepts the argument each menu supplies
and allows `undefined` for the Command Palette.

Run `just codegen` and commit the resulting changes to
`extension/package.json`. CI checks that `contributes.commands` and
`contributes.menus` match the RPC annotations. All other manifest fields
remain hand-written.

### Common Commands

This project uses [just](https://just.systems/) for common development tasks.
Run `just --list` to see all recipes, grouped into `lint`, `fix`, `test`,
`build`, and `setup`. Highlights:

| Command            | Action                                          |
| ------------------ | ----------------------------------------------- |
| `just lint`        | Lint and typecheck Python, Rust and TypeScript   |
| `just fix`         | Autofix and format the workspace and Python      |
| `just test`        | Run Python, tools and extension unit tests       |
| `just test-tools`  | Run the Rust and notebook worker tests          |
| `just test-vscode` | VS Code extension integration tests (slow)      |
| `just coverage-ts` | Combine Vitest and VS Code extension coverage   |
| `just build`       | Bundle the extension                            |

Open `extension/coverage/typescript/lcov-report/index.html` to browse the combined report.
The `typescript-vitest` and `typescript-vscode` directories under `coverage/`
contain each suite’s results. The renderer runs in a separate webview and is excluded.

Recipes that wrap pytest or vitest forward trailing args:

```sh
just test-py -v                    # pytest with verbose output
just test-py tests/test_foo.py     # specific test file
just test-ts --watch               # vitest in watch mode
```

The `extension` profile runs the full VS Code suite with ty. The `pyrefly`
profile repeats the notebook type checker test with Pyrefly. Use `--label`
to select one profile. With `--run` alone, both profiles run the specified file.

```sh
just test-vscode --label extension --run tests/vscode/ruff.test.cjs
just test-vscode --label pyrefly
```

## Architecture

The VS Code extension uses the Rust and TypeScript package in
`packages/tools/` to read, write, and analyze notebooks. Running
cells uses the Python host in `extension/resources/host/` in the selected
interpreter. Start from these entry points:

- VS Code extension: `extension/src/extension.ts`
- Effect layer composition: `extension/src/Main.ts`

Use the source tree to discover individual modules; their names and locations
change as the architecture evolves.

## Effect (Extension)

See the [extension Effect guide](docs/effect-guide.md).
