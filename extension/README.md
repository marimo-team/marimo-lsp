# marimo

A VS Code extension for [marimo](https://github.com/marimo-team/marimo), a
reactive Python notebook that's reproducible, git-friendly, and deployable as
scripts or apps.

![](https://github.com/user-attachments/assets/1221b757-4c82-471d-897c-030d61132e90)

## Features

- 📓 Create, edit, and share marimo notebooks in VS Code
- ✨ Rich output rendering with interactive UI elements
- 📦 Integrated package and environment management
- 🔍 Variables explorer and datasources panel

## Getting Started

1. Install this extension from the VS Code Marketplace
2. Create a new notebook:
   - Press `Cmd+Shift+P` (macOS) or `Ctrl+Shift+P` (Windows/Linux)
   - Run **"Create: New marimo notebook"** and choose where to save it
3. Select a Python environment with marimo installed, or choose **marimo sandbox**
   to manage the notebook's dependencies with `uv`, then run a cell

Open an existing marimo `.py` file with **"marimo: Open as marimo notebook"**.
Platform-specific builds include `uv`, so no separate installation is needed.

### Running notebooks in the Agents window

VS Code enables extensions separately in the Agents window. To run cells,
enable both **Python** and **Python Environments** there. You can add the
following to your user settings and reload the Agents window.

```json
{
  "extensions.supportAgentsWindow": {
    "ms-python.python": true,
    "ms-python.vscode-python-envs": true
  }
}
```

Choose a kernel with marimo installed. If your project's `.venv` is missing
from the picker, add its absolute path to `python-envs.globalSearchPaths`.

## Python Language Features

marimo flags duplicate definitions and dependency cycles as you edit, even
before you run a cell. Runtime exceptions appear in the cell output.

Install [ty](https://marketplace.visualstudio.com/items?itemName=astral-sh.ty)
or [Pyrefly](https://marketplace.visualstudio.com/items?itemName=meta.pyrefly)
for type checking, completions, and navigation. Install
[Ruff](https://marketplace.visualstudio.com/items?itemName=charliermarsh.ruff)
for linting and formatting. All three VS Code extensions are optional.

marimo uses the extensions you enable and their existing settings. Configure
each tool as you would for a Python file, including project rules in
`pyproject.toml`. If both type checkers are enabled, both can report diagnostics.

Public names are available across cells. Names such as `_df` are local to
their cell, so renaming `_df` leaves other cells alone.

## Support

- [marimo Documentation](https://docs.marimo.io/)
- [marimo GitHub Repository](https://github.com/marimo-team/marimo)
- [Report an Issue](https://github.com/marimo-team/marimo-lsp/issues)

## License

Apache 2.0
