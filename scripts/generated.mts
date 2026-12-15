import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** Write a generated file or report drift without modifying it in check mode. */
export function writeGenerated(path: string, source: string) {
  const text = source.replaceAll("\r\n", "\n");
  if (existsSync(path) && readFileSync(path, "utf8").replaceAll("\r\n", "\n") === text) {
    return;
  }

  if (process.argv.includes("--check")) {
    console.error(`${path} is out of date. Run 'just codegen'.`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(path, text);
}
