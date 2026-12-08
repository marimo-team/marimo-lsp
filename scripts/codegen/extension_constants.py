# Copyright 2026 Marimo. All rights reserved.

"""Generate extension constants from package.json and pyproject.toml."""

from __future__ import annotations

import json
import tomllib

import msgspec

from scripts.codegen.output import EXTENSION, ROOT

OUTPUT = EXTENSION / "src" / "constants.ts"
LABEL = "extension constants"


class Notebook(msgspec.Struct):
    type: str


class Contributes(msgspec.Struct):
    notebooks: tuple[Notebook]


class PackageJson(msgspec.Struct):
    contributes: Contributes


def _quoted(value: str) -> str:
    return json.dumps(value)


def generate() -> str:
    package = msgspec.json.decode(
        (EXTENSION / "package.json").read_bytes(),
        type=PackageJson,
    )
    contributes = package.contributes
    notebook_type = contributes.notebooks[0].type
    pyproject = tomllib.loads((ROOT / "pyproject.toml").read_text())
    version = pyproject["tool"]["marimo-lsp"]["minimum-kernel-version"]
    return f"""// AUTO-GENERATED FILE — DO NOT EDIT.
//
// Generated from `extension/package.json` and `pyproject.toml` by `scripts.codegen`.
// Regenerate with `just codegen`.
import {{ Version }} from "./lib/Version.ts";

export const NOTEBOOK_TYPE = {_quoted(notebook_type)};

export const LanguageId = {{
  /**
   * Language ID for Python cells in marimo notebooks.
   *
   * Using a custom language ID ("mo-python") prevents other
   * Python language servers from providing duplicate completions
   * and diagnostics.
   */
  Python: "mo-python",
  /** Language ID for SQL cells in marimo notebooks. */
  Sql: "sql",
  /** Language ID for Markdown cells in marimo notebooks. */
  Markdown: "markdown",
}} as const;

export const MINIMUM_MARIMO_KERNEL_VERSION = Version.make({_quoted(version)});
"""
