/**
 * Prepares the running Python process for debugging and maps its files to notebook cells.
 *
 * @module
 */
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { Effect, FileSystem, Schema } from "effect";

import * as Debug from "../../platform/Debug.ts";
import type * as Notebook from "../notebook/Notebook.ts";
import * as Run from "../notebook/Run.ts";
import * as Dap from "./Dap.ts";

const Endpoint = Schema.Struct({
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  paths: Schema.Record(Schema.String, Schema.NonEmptyString),
});
const decodeEndpoint = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Endpoint),
);

/**
 * Builds scratch code that returns the debugpy port and a filename for each cell ID.
 *
 * A kernel process can call `debugpy.listen` only once. Each attachment
 * reuses that listener and asks marimo for the current cell filenames.
 */
function bootstrapCode(packagePath: string) {
  return `
import builtins as _builtins
import sys as _sys
from marimo._code_mode import get_context as _get_context
from marimo._ast.compiler import get_filename as _get_filename

if not _builtins.hasattr(_sys, "_marimo_debugpy_port"):
    _libs_dir = ${JSON.stringify(NodePath.dirname(packagePath))}
    _sys.path.insert(0, _libs_dir)
    try:
        import debugpy as _debugpy
        # The inline adapter only handles the notebook kernel.
        _debugpy.configure(subProcess=False)
        _, _sys._marimo_debugpy_port = _debugpy.listen(("127.0.0.1", 0))
    finally:
        _sys.path.remove(_libs_dir)

async with _get_context() as _ctx:
    _paths = {_cell.id: _get_filename(_cell.id) for _cell in _ctx.cells}
{"port": _sys._marimo_debugpy_port, "paths": _paths}
`.trim();
}

function failure(detail: string) {
  return new Debug.Error({
    message: `Could not start the Python debugger. ${detail}`,
  });
}

/** Attaches to the runtime that evaluated the setup code and waits for breakpoints. */
export const attach = Effect.fn("Debugpy.attach")(
  function* (notebook: Notebook.Runtime, packagePath: string) {
    const debug = yield* Debug.Service;

    const run = yield* notebook.execute(bootstrapCode(packagePath));
    const result = yield* run.changes.pipe(Run.completed);
    const scratch = Run.scratchExecution(result);

    const state = scratch?.execution.state;
    const outcome = state?.status === "completed" ? state.outcome : undefined;
    if (outcome?.kind === "failed") {
      return yield* failure(outcome.error.message);
    }

    if (outcome?.kind !== "succeeded") {
      const runOutcome = result.state.outcome;
      if (runOutcome.kind === "failed" && runOutcome.message) {
        return yield* failure(runOutcome.message);
      }
      return yield* failure("Debugger setup did not finish.");
    }

    const output = scratch?.output?.media;
    if (output?.mimetype !== "application/json") {
      return yield* failure("Expected a JSON result from the kernel.");
    }
    const endpoint = yield* decodeEndpoint(output.data).pipe(
      Effect.mapError(() => failure("Invalid listener or cell paths.")),
    );

    // debugpy checks for files even when Python has the source in linecache.
    // Own the directory for this attachment so cleanup survives a kernel exit.
    const fs = yield* FileSystem.FileSystem;
    const first = Object.values(endpoint.paths)[0];
    if (!first) {
      return yield* failure("The kernel did not provide any cell paths.");
    }
    const directory = NodePath.dirname(first);
    const parent = yield* fs.realPath(NodePath.dirname(directory));
    const temp = yield* fs.realPath(NodeOs.tmpdir());
    if (parent !== temp || !/^marimo_\d+$/.test(NodePath.basename(directory))) {
      return yield* failure("Invalid marimo source directory.");
    }

    // Exclusive creation ensures we never take ownership of an existing directory.
    yield* Effect.acquireRelease(
      fs.makeDirectory(directory, { mode: 0o700 }),
      () =>
        fs
          .remove(directory, { recursive: true, force: true })
          .pipe(Effect.ignore({ log: true })),
    );

    const cellPaths = new Map<string, string>();
    for (const source of run.sources) {
      const path = endpoint.paths[source.id];
      if (typeof path !== "string" || NodePath.dirname(path) !== directory) {
        return yield* failure("The kernel returned an invalid cell path.");
      }
      yield* fs.writeFileString(path, source.code.replaceAll("\r\n", "\n"), {
        flag: "wx",
        mode: 0o600,
      });
      cellPaths.set(source.cell.document.uri.toString(), path);
    }

    const session = yield* debug.attach(
      {
        type: Debug.debugType,
        request: "attach",
        name: "Debug cell",
        justMyCode: false,
      },
      (send) => Dap.make(endpoint.port, cellPaths, send),
    );

    return { ...session, sources: run.sources };
  },
  Effect.timeoutOrElse({
    duration: "60 seconds",
    orElse: () =>
      Effect.fail(failure("Timed out waiting for debugger configuration.")),
  }),
);
