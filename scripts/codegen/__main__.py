# Copyright 2026 Marimo. All rights reserved.

"""Run every repository code generator through one command."""

from __future__ import annotations

import argparse
import pathlib
import subprocess
from collections.abc import Callable

from scripts.codegen import (
    extension_commands,
    extension_constants,
)
from scripts.codegen.output import ROOT, write_text, write_typescript

Generator = tuple[str, pathlib.Path, Callable[[], str]]


def library_rpcs() -> str:
    source = subprocess.run(
        [  # noqa: S607
            "pnpm",
            "-C",
            "extension",
            "exec",
            "node",
            "scripts/generate-bundled-rpcs.mts",
        ],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        check=True,
        encoding="utf-8",
    ).stdout
    return subprocess.run(
        ["uv", "run", "ruff", "format", "-"],  # noqa: S607
        cwd=ROOT,
        input=source,
        stdout=subprocess.PIPE,
        check=True,
        encoding="utf-8",
    ).stdout


GENERATORS: tuple[Generator, ...] = (
    (
        extension_constants.LABEL,
        extension_constants.OUTPUT,
        extension_constants.generate,
    ),
    (
        extension_commands.LABEL,
        extension_commands.OUTPUT,
        extension_commands.generate,
    ),
    ("marimo library RPCs", ROOT / "src/marimo_lsp/_generated.py", library_rpcs),
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="fail if any checked-in generated file has drifted",
    )
    check = parser.parse_args().check

    drifted: list[pathlib.Path] = []
    for label, output, generate in GENERATORS:
        write = write_typescript if output.suffix == ".ts" else write_text
        current = write(output, generate(), check=check)
        if current:
            print(f"✓ {label}: {output}")
        else:
            drifted.append(output)
            print(f"✗ {label}: {output} is out of date")

    if drifted:
        print("Run `just codegen` to regenerate checked-in sources.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
