/**
 * Registers a notebook controller for each Python environment.
 *
 * @module
 *
 * Selecting a controller starts displaying its results for that notebook.
 * The kernel starts on the first run and stays alive when the user changes
 * the selection. Running with a different controller starts a new kernel.
 */
import * as NodePath from "node:path";

import type * as py from "@vscode/python-extension";
import {
  Context,
  Data,
  Effect,
  Exit,
  Layer,
  Option,
  Scope,
  Stream,
} from "effect";
import type * as vscode from "vscode";

import { LanguageId, NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as PythonExtension from "../../python/PythonExtension.ts";
import * as CellOutputs from "./CellOutputs.ts";
import type * as Notebook from "./Notebook.ts";
import * as OpenNotebooks from "./OpenNotebooks.ts";

/** The notebook has no selected Python kernel or its interpreter could not be resolved. */
export class EnvironmentError extends Data.TaggedError(
  "Controllers.EnvironmentError",
)<{
  readonly message: string;
}> {}

/** The Python environment chosen for one notebook. */
export interface Selection {
  readonly target: Notebook.RunTarget;
  /** Returns false after a switch, even if the user selects the same controller again. */
  readonly isCurrent: () => boolean;
}

export interface Interface {
  /** Resolves the selected interpreter without starting a kernel or executing a cell. */
  readonly resolveSelection: (
    document: vscode.NotebookDocument,
  ) => Effect.Effect<Selection, EnvironmentError>;
}

/** Provides the current controller selection to notebook commands. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Controllers",
) {}

type Selections = WeakMap<
  vscode.NotebookDocument,
  {
    readonly resolveTarget: Effect.Effect<Notebook.RunTarget, EnvironmentError>;
  }
>;

const registerController = Effect.fnUntraced(function* (
  env: py.Environment,
  selections: Selections,
) {
  const code = yield* VsCode.Service;
  const notebooks = yield* OpenNotebooks.Service;
  const python = yield* PythonExtension.Service;
  const id = `marimo-${env.path}`;

  const resolveTarget = Effect.gen(function* () {
    const executable =
      env.executable.uri ??
      Option.getOrUndefined(yield* python.resolveEnvironment(env))?.executable
        .uri;
    if (!executable) {
      return yield* new EnvironmentError({
        message: `No Python executable was found for ${env.path}. Select another notebook kernel.`,
      });
    }

    return { pythonExecutable: executable.fsPath, controllerId: id };
  });

  const controller = yield* code.notebooks.registerController({
    id,
    notebookType: NOTEBOOK_TYPE,
    label:
      env.environment?.name ??
      NodePath.basename(env.environment?.folderUri.fsPath ?? env.path),
    description: env.path,
    supportedLanguages: [LanguageId.Python],
    interrupt: notebooks.interrupt,
    execute: (cells) =>
      Effect.gen(function* () {
        if (!cells.length) {
          return;
        }

        const target = yield* resolveTarget;
        yield* notebooks.withRuntime(cells[0].notebook, target, (notebook) =>
          notebook.run(cells),
        );
      }).pipe(
        Effect.catch((error) => code.window.showErrorMessage(error.message)),
      ),
  });

  yield* controller.whileSelected((document) =>
    Effect.gen(function* () {
      // Each selection has its own identity. A late cleanup for the previous
      // controller must leave the new selection intact.
      const selection = { resolveTarget };
      yield* Effect.acquireRelease(
        Effect.sync(() => selections.set(document, selection)),
        () =>
          Effect.sync(() => {
            if (selections.get(document) === selection) {
              selections.delete(document);
            }
          }),
      );

      yield* CellOutputs.renderChanges(controller, notebooks.observe(document));
    }),
  );
});

/** Registers controllers for known environments and tracks additions and removals until the scope closes. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const python = yield* PythonExtension.Service;
    const scope = yield* Effect.scope;
    const selections: Selections = new WeakMap();
    const controllerScopes = new Map<string, Scope.Closeable>();
    const changes = yield* python.subscribeEnvironmentChanges;

    const refreshControllers = Effect.fnUntraced(function* () {
      const environments = yield* python.knownEnvironments;
      const paths = new Set(environments.map((env) => env.path));
      for (const [path, controllerScope] of controllerScopes) {
        if (!paths.has(path)) {
          controllerScopes.delete(path);
          yield* Scope.close(controllerScope, Exit.void);
        }
      }
      for (const env of environments) {
        if (controllerScopes.has(env.path)) {
          continue;
        }
        const controllerScope = yield* Scope.fork(scope);
        yield* registerController(env, selections).pipe(
          Scope.provide(controllerScope),
        );
        controllerScopes.set(env.path, controllerScope);
      }
    });

    yield* refreshControllers();
    yield* changes.pipe(
      Stream.runForEach(refreshControllers),
      Effect.forkScoped,
    );

    const resolveSelection = Effect.fn("Controllers.resolveSelection")(
      function* (document: vscode.NotebookDocument) {
        const selection = selections.get(document);
        if (!selection) {
          return yield* new EnvironmentError({
            message: "Select a Python kernel for this notebook first.",
          });
        }

        return {
          target: yield* selection.resolveTarget,
          isCurrent: () => selections.get(document) === selection,
        };
      },
    );

    return Service.of({ resolveSelection });
  }),
);
