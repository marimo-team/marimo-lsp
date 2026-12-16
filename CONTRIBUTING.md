## Quick Start

Install [uv](https://docs.astral.sh/uv/), [pnpm](https://pnpm.io/),
[just](https://just.systems/) and [rustup](https://rustup.rs/).
Run these commands from the repository root.

```sh
just setup
uv sync
code .
```

Press **F5** in VS Code and open a marimo notebook in the new window.

## Development

Run `just build` from the repository root. It rebuilds the notebook tools
when needed. Both `just setup` and `just setup-marimo` discard local
changes in `.cache/marimo`, including untracked files.

## Where to make a change

- **Notebook files and analysis** belong in [the notebook tools](packages/tools/).
  Opening, editing and saving a notebook must work without a Python kernel.
  The [serializer test](extension/tests/binding/notebook/Serializer.test.ts)
  checks that saved files match what marimo writes.
- **Editor behavior** belongs in the [VS Code extension](extension/src/).
  Start with the [command declarations](extension/src/commands/Protocol.ts)
  for commands and menus. See the [Effect guide](docs/effect-guide.md)
  for services and tests.
- **Cell execution** runs in the [Python host](extension/resources/host/)
  using the interpreter the user selected. It may have an older version
  of marimo than the one bundled with the extension.

## Testing

Run `just lint` and `just test` from the repository root. For changes that
depend on VS Code itself, also run `just test-vscode`.

You can run a single suite or file while iterating.

```sh
just test-tools
just test-py tests/test_notebook_host.py
just test-ts tests/binding/notebook/Serializer.test.ts
just test-vscode --label extension --run tests/vscode/ruff.test.cjs
```

Run `just --list` for all recipes. To install the optional Git hooks,
run `uvx pre-commit install`.
