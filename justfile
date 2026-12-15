# marimo-lsp justfile
# Run `just` to see available recipes

default:
    @just --list

# lint ---------------------------------------------------------------

[group('lint')]
lint: lint-py lint-ts

[group('lint')]
lint-py:
    uv run ruff check
    uv run ty check

[group('lint')]
lint-ts:
    pnpm exec turbo run check

# fix ----------------------------------------------------------------

[group('fix')]
fix: fix-py fix-ts

[group('fix')]
fix-py:
    uv run ruff format
    uv run ruff check --fix

[group('fix')]
fix-ts:
    pnpm -r run fix

# test ---------------------------------------------------------------

[group('test')]
test: test-py test-tools test-ts

[group('test')]
test-tools:
    pnpm exec turbo run test --filter=@marimo-team/tools

[group('test')]
test-py *args:
    uv run pytest {{args}}

[group('test')]
test-ts *args:
    pnpm -C extension test {{args}}

# Combine Vitest and VS Code hits in extension/coverage/typescript.
[group('test')]
coverage-ts:
    just test-ts --coverage --coverage.reportsDirectory=coverage/typescript-vitest
    MARIMO_TEST_COVERAGE=coverage/typescript-vscode/coverage-final.json just test-vscode
    pnpm -C extension exec node scripts/coverage-report.mjs

[group('test')]
test-vscode *args:
    pnpm -C extension test:extension {{args}}

# build --------------------------------------------------------------

[group('build')]
build:
    pnpm -C extension build

# Regenerate every checked-in source file
[group('build')]
codegen:
    pnpm -r run codegen

# Check generated sources without modifying them
[group('build')]
codegen-check:
    pnpm -r run codegen --check

# setup --------------------------------------------------------------

[group('setup')]
setup: setup-marimo
    pnpm install --frozen-lockfile
    pnpm --filter @marimo-team/tools run setup
    pnpm exec turbo run build --filter=@marimo-team/tools

[group('setup')]
setup-marimo:
    uv run --no-project python -m scripts.marimo_source

[group('setup')]
download-tutorials:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p extension/tutorials
    BASE_URL="https://raw.githubusercontent.com/marimo-team/marimo/main/marimo/_tutorials"
    TUTORIALS=(dataflow.py fileformat.py for_jupyter_users.py intro.py layout.py markdown.py plots.py sql.py ui.py)
    for tutorial in "${TUTORIALS[@]}"; do
        echo "Downloading $tutorial..."
        curl -fsSL "$BASE_URL/$tutorial" -o "extension/tutorials/$tutorial"
    done
    echo "All tutorials downloaded successfully!"
