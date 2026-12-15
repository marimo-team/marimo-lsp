# Copyright 2026 Marimo. All rights reserved.

"""Run every repository code generator through one command."""

from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
from collections.abc import Callable

from scripts.codegen import extension_constants
from scripts.codegen.output import EXTENSION, ROOT, write_text, write_typescript

Generator = tuple[str, pathlib.Path, Callable[[], str]]


def extension_manifest() -> str:
    output = subprocess.check_output(
        [  # noqa: S607
            "pnpm",
            "-C",
            "extension",
            "--silent",
            "exec",
            "node",
            "scripts/generate-command-contributions.mts",
        ],
        cwd=ROOT,
        encoding="utf-8",
    )
    source = (EXTENSION / "package.json").read_text(encoding="utf-8")
    manifest = json.loads(source)
    entries = json.loads(output)
    contributes = manifest["contributes"]
    if all(contributes.get(key) == value for key, value in entries.items()):
        return source
    contributes.update(entries)
    return json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"


GENERATORS: tuple[Generator, ...] = (
    (
        extension_constants.LABEL,
        extension_constants.OUTPUT,
        extension_constants.generate,
    ),
    (
        "commands and menus from extension/src/commands/Protocol.ts",
        EXTENSION / "package.json",
        extension_manifest,
    ),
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
