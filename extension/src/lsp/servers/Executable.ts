/**
 * Resolves language server executables in the user's environment.
 * @module
 */
import * as NodePath from "node:path";

import { Config, Effect, FileSystem } from "effect";

/** Looks beside a Python interpreter or in its environment, then optionally on PATH. */
export const find = Effect.fnUntraced(function* (
  name: string,
  {
    interpreter,
    searchPath,
  }: { readonly interpreter?: string; readonly searchPath: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const directories: string[] = [];
  if (interpreter) {
    const info = yield* fs
      .stat(interpreter)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (info?.type === "Directory") {
      directories.push(
        NodePath.join(
          interpreter,
          process.platform === "win32" ? "Scripts" : "bin",
        ),
      );
    } else if (info?.type === "File") {
      const directory = NodePath.dirname(interpreter);
      directories.push(directory);
      if (process.platform === "win32")
        directories.push(NodePath.join(directory, "Scripts"));
    }
  }
  if (searchPath) {
    const path = yield* Config.String("PATH").pipe(
      Effect.orElseSucceed(() => ""),
    );
    directories.push(...path.split(NodePath.delimiter));
  }
  for (const directory of directories) {
    if (!directory) continue;
    const candidate = NodePath.join(directory, name);
    const info = yield* fs
      .stat(candidate)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      info?.type === "File" &&
      (process.platform === "win32" || (info.mode & 0o111) !== 0)
    ) {
      return candidate;
    }
  }
  return undefined;
});
