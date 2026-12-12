/**
 * Recognizes VS Code values shared by commands and notebook bindings.
 *
 * @module
 */
import { Schema } from "effect";
import type * as vscode from "vscode";

export const Uri = Schema.declare<vscode.Uri>(
  (value): value is vscode.Uri =>
    typeof value === "object" &&
    value !== null &&
    "scheme" in value &&
    typeof value.scheme === "string" &&
    "path" in value &&
    typeof value.path === "string" &&
    "with" in value &&
    typeof value.with === "function" &&
    "toString" in value &&
    typeof value.toString === "function",
  { identifier: "vscode.Uri" },
);

export const NotebookCell = Schema.declare<vscode.NotebookCell>(
  (value): value is vscode.NotebookCell =>
    typeof value === "object" &&
    value !== null &&
    "index" in value &&
    typeof value.index === "number" &&
    "notebook" in value &&
    typeof value.notebook === "object" &&
    value.notebook !== null &&
    "uri" in value.notebook &&
    Schema.is(Uri)(value.notebook.uri) &&
    "document" in value &&
    typeof value.document === "object" &&
    value.document !== null,
  { identifier: "vscode.NotebookCell" },
);
