// AUTO-GENERATED FILE — DO NOT EDIT.
//
// Generated from `extension/package.json` and `pyproject.toml` by `scripts.codegen`.
// Regenerate with `just codegen`.
import { Version } from "./lib/Version.ts";

export const NOTEBOOK_TYPE = "marimo-notebook";

export const LanguageId = {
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
} as const;

export const MINIMUM_MARIMO_KERNEL_VERSION = Version.make("0.23.11");
