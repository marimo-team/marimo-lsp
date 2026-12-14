/**
 * Registers a notebook controller for each Python environment.
 * @module
 *
 * Selecting a controller starts displaying its results for that notebook.
 * The kernel starts on the first run and stays alive when the user changes
 * the selection. Running with a different controller starts a new kernel.
 */
import {
  Context,
  Data,
  Effect,
  Equal,
  Exit,
  FiberMap,
  Layer,
  Option,
  Scope,
  Stream,
} from "effect";
import type * as vscode from "vscode";

import { LanguageId, NOTEBOOK_TYPE } from "../../constants.ts";
import type * as Notebooks from "../../platform/Notebooks.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as Environments from "../../python/Environments.ts";
import * as CellOutputs from "./CellOutputs.ts";
import type * as Notebook from "./Notebook.ts";
import * as OpenNotebooks from "./OpenNotebooks.ts";

/** The notebook has no selected Python kernel. */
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

/** Keeps the kernel picker in sync with discovery and each notebook's Python project. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const notebooks = yield* OpenNotebooks.Service;
    const python = yield* Environments.Service;
    const scope = yield* Effect.scope;
    const selections = new WeakMap<
      vscode.NotebookDocument,
      () => Notebook.RunTarget
    >();
    const preferred = new Map<vscode.NotebookDocument, string>();
    const registrations = new Map<
      string,
      {
        scope: Scope.Closeable;
        controller: Notebooks.Controller;
        updateCommand: (command: Environments.Command) => void;
      }
    >();

    /** Registers a kernel for the lifetime of a discovered environment. */
    const registerController = Effect.fnUntraced(function* (
      environment: Environments.Environment,
    ) {
      const id = `marimo-${environment.id}`;
      let target: Notebook.RunTarget = {
        controllerId: id,
        python: environment.command,
      };

      const controller = yield* code.notebooks.registerController({
        id,
        notebookType: NOTEBOOK_TYPE,
        label: environment.displayName,
        description: environment.displayPath,
        supportedLanguages: [LanguageId.Python],
        interrupt: notebooks.interrupt,
        execute: (cells) =>
          Effect.gen(function* () {
            if (!cells.length) {
              return;
            }

            yield* notebooks.withRuntime(
              cells[0].notebook,
              target,
              (notebook) => notebook.run(cells),
            );
          }).pipe(
            Effect.catch((error) =>
              code.window.showErrorMessage(error.message),
            ),
          ),
      });

      yield* controller.whileSelected((document) =>
        Effect.gen(function* () {
          // Each selection has its own identity. A late cleanup for the previous
          // controller must leave the new selection intact.
          const selection = () => target;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (selections.get(document) === selection) {
                selections.delete(document);
              }
            }),
          );
          selections.set(document, selection);

          yield* CellOutputs.renderChanges(
            controller,
            notebooks.observe(document),
          );
        }),
      );

      return {
        controller,
        updateCommand(command: Environments.Command) {
          if (!Equal.equals(target.python, command)) {
            target = { controllerId: id, python: command };
          }
        },
      };
    });

    const refreshControllers = Effect.fnUntraced(function* (
      environments: readonly Environments.Environment[],
    ) {
      const ids = new Set(environments.map((environment) => environment.id));
      for (const [id, registration] of registrations) {
        if (!ids.has(id)) {
          registrations.delete(id);
          yield* Scope.close(registration.scope, Exit.void);
        }
      }

      for (const environment of environments) {
        const existing = registrations.get(environment.id);
        if (existing) {
          existing.updateCommand(environment.command);
          continue;
        }

        const controllerScope = yield* Scope.fork(scope);
        const registration = yield* registerController(environment).pipe(
          Scope.provide(controllerScope),
        );
        registrations.set(environment.id, {
          ...registration,
          scope: controllerScope,
        });
        // The project selection can arrive before this environment is discovered.
        for (const [document, id] of preferred) {
          if (id === environment.id) {
            yield* registration.controller.setPreferred(document, true);
          }
        }
      }
    });

    // Start on the first notebook and keep one discovery stream for this window.
    const startDiscovery = yield* python.environments.pipe(
      Stream.runForEach(refreshControllers),
      Effect.forkIn(scope),
      Effect.cached,
    );

    // VS Code remembers affinity by URI, even after the document closes.
    const clearPreferred = Effect.fnUntraced(function* (
      document: vscode.NotebookDocument,
    ) {
      const id = preferred.get(document);
      preferred.delete(document);
      const previous = id && registrations.get(id);
      if (previous) {
        yield* previous.controller.setPreferred(document, false);
      }
    });

    const watchers = yield* FiberMap.make<vscode.NotebookDocument>();
    const watchSelection = (document: vscode.NotebookDocument) =>
      python.selection(document.uri).pipe(
        Stream.map(
          (selection) => Option.getOrUndefined(selection.environment)?.id,
        ),
        Stream.changes,
        Stream.runForEach((id) =>
          Effect.gen(function* () {
            yield* clearPreferred(document);
            if (id === undefined) {
              return;
            }
            preferred.set(document, id);
            const registration = registrations.get(id);
            if (registration) {
              yield* registration.controller.setPreferred(document, true);
            }
          }),
        ),
      );

    yield* code.workspace.watchNotebooks(NOTEBOOK_TYPE, {
      opened: (document) =>
        Effect.gen(function* () {
          yield* startDiscovery;
          yield* FiberMap.run(
            watchers,
            Equal.byReferenceUnsafe(document),
            watchSelection(document),
          );
        }),
      changed: () => Effect.void,
      closed: (document) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(watchers, Equal.byReferenceUnsafe(document));
          yield* clearPreferred(document);
        }),
    });

    const resolveSelection = Effect.fn("Controllers.resolveSelection")(
      function* (document: vscode.NotebookDocument) {
        const selection = selections.get(document);
        if (!selection) {
          return yield* new EnvironmentError({
            message: "Select a Python kernel for this notebook first.",
          });
        }

        const target = selection();
        return {
          target,
          isCurrent: () =>
            selections.get(document) === selection && selection() === target,
        };
      },
    );

    return Service.of({ resolveSelection });
  }),
);
