/**
 * Generates extension constants and VS Code contributions.
 * @module
 */
import * as NodeFs from "node:fs";

import { Context, Schema } from "effect";
import * as Toml from "smol-toml";

import * as Generated from "../../scripts/generated.mts";
import * as Command from "../src/commands/Command.ts";
import * as Protocol from "../src/commands/Protocol.ts";

const commands = [];
const menus: Record<
  string,
  Array<{ command: string; when: string; group: string }>
> = {};

for (const [command, rpc] of Protocol.Rpcs.requests) {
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

const manifest = JSON.parse(NodeFs.readFileSync("package.json", "utf8"));
Object.assign(manifest.contributes, { commands, menus });
Generated.write("package.json", JSON.stringify(manifest, null, 2) + "\n");

const { type } = manifest.contributes.notebooks[0];
const project = Schema.decodeUnknownSync(
  Schema.Struct({
    tool: Schema.Struct({
      "marimo-lsp": Schema.Struct({ "minimum-kernel-version": Schema.String }),
    }),
  }),
)(Toml.parse(NodeFs.readFileSync("../pyproject.toml", "utf8")));
const version = project.tool["marimo-lsp"]["minimum-kernel-version"];

Generated.write(
  "src/constants.ts",
  `// AUTO-GENERATED FILE — DO NOT EDIT.
//
// Generated from \`extension/package.json\` and \`pyproject.toml\`.
// Regenerate with \`just codegen\`.
import { Version } from "./lib/Version.ts";

export const NOTEBOOK_TYPE = ${JSON.stringify(type)};

// A distinct ID keeps other Python language servers from reporting duplicate diagnostics.
export const LanguageId = { Python: ${JSON.stringify(manifest.contributes.languages[0].id)} } as const;

export const MINIMUM_MARIMO_KERNEL_VERSION = Version.make(${JSON.stringify(version)});
`,
);
