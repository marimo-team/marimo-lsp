/**
 * Generates extension constants and VS Code contributions.
 * @module
 */
import { readFileSync } from "node:fs";

import { Context, Schema } from "effect";
import { parse } from "smol-toml";

import { writeGenerated } from "../../scripts/generated.mts";
import * as Command from "../src/commands/Command.ts";
import { Rpcs } from "../src/commands/Protocol.ts";

const commands = [];
const menus: Record<
  string,
  Array<{ command: string; when: string; group: string }>
> = {};

for (const [command, rpc] of Rpcs.requests) {
  const {
    title,
    menus: locations,
    ...metadata
  } = Context.getUnsafe(rpc.annotations, Command.Contribution);
  commands.push({ command, title, category: "marimo", ...metadata });
  for (const { location, ...item } of locations) {
    (menus[location] ??= []).push({ command, ...item });
  }
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
Object.assign(manifest.contributes, { commands, menus });
writeGenerated("package.json", JSON.stringify(manifest, null, 2) + "\n");

const { type } = manifest.contributes.notebooks[0];
const project = Schema.decodeUnknownSync(
  Schema.Struct({
    tool: Schema.Struct({
      "marimo-lsp": Schema.Struct({ "minimum-kernel-version": Schema.String }),
    }),
  }),
)(parse(readFileSync("../pyproject.toml", "utf8")));
const version = project.tool["marimo-lsp"]["minimum-kernel-version"];
if (typeof type !== "string") throw new Error("Expected a notebook type");

writeGenerated(
  "src/constants.ts",
  `// AUTO-GENERATED FILE — DO NOT EDIT.
//
// Generated from \`extension/package.json\` and \`pyproject.toml\`.
// Regenerate with \`just codegen\`.
import { Version } from "./lib/Version.ts";

export const NOTEBOOK_TYPE = ${JSON.stringify(type)};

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

export const MINIMUM_MARIMO_KERNEL_VERSION = Version.make(${JSON.stringify(version)});
`,
);
