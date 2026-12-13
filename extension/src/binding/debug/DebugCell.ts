/**
 * Runs the selected cell under the debugger and owns each notebook's debug session.
 *
 * @module
 */
import { Deferred, Effect, Equal, Fiber, FiberMap, Option } from "effect";
import type * as vscode from "vscode";

import { defineCommand } from "../../commands.ts";
import { MarimoCommands } from "../../commands/MarimoCommands.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as PythonExtension from "../../python/PythonExtension.ts";
import * as Controllers from "../notebook/Controllers.ts";
import * as OpenNotebooks from "../notebook/OpenNotebooks.ts";
import * as Debugpy from "./Debugpy.ts";

/** Creates the command and releases its sessions when the binding closes. */
export const make = Effect.gen(function* () {
  const code = yield* VsCode.Service;
  const controllers = yield* Controllers.Service;
  const python = yield* PythonExtension.Service;
  const notebooks = yield* OpenNotebooks.Service;
  const sessions = yield* FiberMap.make<vscode.NotebookDocument>();

  const handler = Effect.fn("command.debugCell")(function* (
    selected: Option.Option<vscode.NotebookCell>,
  ) {
    if (Option.isNone(selected)) {
      yield* code.window.showWarningMessage(
        "Select a marimo notebook cell to debug.",
      );
      return;
    }

    const cell = selected.value;
    const document = Equal.byReferenceUnsafe(cell.notebook);
    const version = cell.document.version;
    const submitted = yield* Deferred.make<void>();

    const start = Effect.gen(function* () {
      const selection = yield* controllers.resolveSelection(document);
      const packagePath = yield* python.debuggerPackagePath;
      if (!packagePath) {
        yield* code.window.showErrorMessage(
          "Install or enable the Python Debugger extension (ms-python.debugpy) to debug marimo cells.",
        );
        return;
      }

      const isCurrent = () =>
        selection.isCurrent() &&
        !document.isClosed &&
        cell.index >= 0 &&
        cell.document.version === version;
      if (!isCurrent()) {
        yield* code.window.showWarningMessage(
          "The cell or selected kernel changed. Try again.",
        );
        return;
      }

      yield* notebooks.withRuntime(
        document,
        selection.target,
        Effect.fn(function* (notebook) {
          const session = yield* Debugpy.attach(notebook, packagePath);

          // Breakpoints can refer to any cell. Check live documents because a
          // change can reach VS Code before the notebook model receives it.
          yield* notebook.run(
            [cell],
            () =>
              isCurrent() &&
              session.isActive() &&
              document.cellCount === session.sources.length &&
              session.sources.every(
                (source, i) =>
                  document.cellAt(i) === source.cell &&
                  source.cell.document.version === source.version,
              ),
          );

          yield* Deferred.succeed(submitted, undefined);
          yield* session.closed;
        }),
      );
    });

    // Wait for the previous adapter to detach before reusing its listener.
    yield* FiberMap.remove(sessions, document);
    const session = yield* FiberMap.run(sessions, document, start);

    // The command returns at submission. The session stays in the map until
    // the user disconnects, the runtime ends, or a new command replaces it.
    yield* Deferred.await(submitted).pipe(
      Effect.raceFirst(Fiber.join(session)),
      Effect.onInterrupt(() => Fiber.interrupt(session)),
      Effect.catch((error) => code.window.showErrorMessage(error.message)),
    );
  });

  return defineCommand(MarimoCommands.debugCell, handler);
});
