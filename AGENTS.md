# Repository instructions

## Project

This repository contains:

- Notebook analysis and serialization under `packages/tools/`.
- The Python kernel host under `extension/resources/host/`.
- A TypeScript VS Code extension under `extension/`.

Start architectural investigation from the current entry points:

- Extension: `extension/src/extension.ts`
- Effect layer composition: `extension/src/Main.ts`

Use `rg` and the source tree to discover current modules. Do not rely on
documentation inventories of filenames; this codebase changes frequently.

Use namespace imports for Node built-ins, e.g. `import * as NodeFs from "node:fs"`.
Effect already exports namespaces, so keep imports like `import { Schema } from "effect"`.

Begin JSDoc with a one-sentence summary. For a module comment, put `@module`
on its own line after the summary. Add a separate paragraph only when callers
need more detail. Explain constraints and surprising behavior. Skip comments
that just repeat the code.

## Tooling

- Never invoke `python`, `python3`, or `pip` directly. Always use `uv`.
- Use `pnpm -C extension` for extension commands.
- Run `just --list` to discover supported repository tasks.
- Prefer targeted checks while iterating, then run the relevant `just` lint and
  test recipes before finishing.

The extension links packages from the pinned checkout under `.cache/marimo`.
Follow `CONTRIBUTING.md` when preparing or updating that checkout.

## Learning more about Effect

This repository uses the Effect TypeScript library.

Before writing Effect code, inspect the relevant APIs and concepts in
`extension/node_modules/effect/src`. This source always matches the installed
version.

Follow `docs/effect-guide.md` for new or touched Effect modules. Prefer existing
Effect primitives and local patterns over introducing parallel abstractions.

## Generated files

Do not edit files marked as generated.

Run `just codegen` after changing their source inputs and use
`just codegen-check` to verify generated output.

## marimo compatibility

`pyproject.toml` contains two separate marimo version policies:

- The exact `marimo-base` dependency is the bundled server/frontend version.
- `tool.marimo-lsp.minimum-kernel-version` is the supported user-kernel floor.

Do not update or conflate them unless the task explicitly requires it.

## Testing

- Python tests: `just test-py [args]`
- Rust and notebook tools tests: `just test-tools`
- Extension TypeScript tests: `just test-ts [args]`
- User-facing VS Code behavior: `just test-vscode [args]`
- Full lint: `just lint`

Extension tests live in `extension/tests` and mirror `extension/src`, with
fakes in `tests/fake`, helpers in `tests/lib`, data in `tests/fixtures`, and
the extension-host suite in `tests/vscode`. See the Testing section of
`docs/effect-guide.md` before adding a test.
