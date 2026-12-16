import * as NodeFs from "node:fs";

/**
 * Writes a generated file, or reports stale output under `--check`.
 *
 * A checkout with CRLF line endings should pass the same check as one with LF.
 */
export function write(path: string, source: string) {
  const text = source.replaceAll("\r\n", "\n");
  if (
    NodeFs.existsSync(path) &&
    NodeFs.readFileSync(path, "utf8").replaceAll("\r\n", "\n") === text
  ) {
    return;
  }

  if (process.argv.includes("--check")) {
    console.error(`${path} is out of date. Run 'just codegen'.`);
    process.exitCode = 1;
    return;
  }
  NodeFs.writeFileSync(path, text);
}
