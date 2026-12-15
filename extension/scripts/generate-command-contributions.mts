/**
 * Derives VS Code command and menu contributions from the command RPCs.
 * @module
 */
import { Context } from "effect";

import * as Contribution from "../src/commands/Contribution.ts";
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
  } = Context.getUnsafe(rpc.annotations, Contribution.Annotation);
  commands.push({ command, title, category: "marimo", ...metadata });
  for (const { location, ...item } of locations) {
    (menus[location] ??= []).push({ command, ...item });
  }
}

process.stdout.write(JSON.stringify({ commands, menus }));
