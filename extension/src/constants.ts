// AUTO-GENERATED FILE — DO NOT EDIT.
//
// Generated from `extension/package.json` and `pyproject.toml`.
// Regenerate with `just codegen`.
import { Version } from "./lib/Version.ts";

export const NOTEBOOK_TYPE = "marimo-notebook";

// A distinct ID keeps other Python language servers from reporting duplicate diagnostics.
export const LanguageId = { Python: "mo-python" } as const;

export const BUNDLED_MARIMO_VERSION = "0.26.1";
export const MINIMUM_MARIMO_KERNEL_VERSION = Version.make("0.26.0");
