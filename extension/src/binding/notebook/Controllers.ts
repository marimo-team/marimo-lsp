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
  Cause,
  Effect,
  Equal,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Scope,
  Stream,
} from "effect";
import type * as vscode from "vscode";

import { LanguageId, NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as VsCodeInterop from "../../platform/VsCodeInterop.ts";
import * as PythonExtension from "../../python/PythonExtension.ts";
import * as CellOutputs from "./CellOutputs.ts";
import * as OpenNotebooks from "./OpenNotebooks.ts";

const registerController = Effect.fnUntraced(function* (env: py.Environment) {
  const code = yield* VsCode.Service;
  const notebooks = yield* OpenNotebooks.Service;
  const python = yield* PythonExtension.Service;
  const context = yield* Effect.context();
  const runFork = Effect.runForkWith(context);
  const scope = yield* Effect.scope;
  // Removing the environment cancels the handler. VS Code should see a
  // completed callback on cancellation, while defects still reject it.
  const runHandler = (handler: Effect.Effect<void>) =>
    handler.pipe(
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
      Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.void),
      Effect.runPromiseWith(context),
    );
  const label =
    env.environment?.name ??
    NodePath.basename(env.environment?.folderUri.fsPath ?? env.path);
  const controller = yield* code.notebooks.createNotebookController(
    `marimo-${env.path}`,
    NOTEBOOK_TYPE,
    label,
  );
  controller.description = env.path;
  controller.supportedLanguages = [LanguageId.Python];
  const outputSubscriptions = yield* FiberMap.make<
    vscode.NotebookDocument,
    void,
    never
  >();
  yield* VsCodeInterop.acquireDisposable(() =>
    controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
      const key = Equal.byReferenceUnsafe(notebook);
      if (selected) {
        runFork(
          FiberMap.run(
            outputSubscriptions,
            key,
            CellOutputs.renderChanges(
              code,
              controller,
              notebooks.observe(notebook),
            ),
          ),
        );
      } else {
        runFork(FiberMap.remove(outputSubscriptions, key));
      }
    }),
  );
  controller.interruptHandler = (document) =>
    runHandler(notebooks.interrupt(document));
  controller.executeHandler = (cells) =>
    runHandler(
      Effect.gen(function* () {
        const executable =
          env.executable.uri ??
          Option.getOrUndefined(yield* python.resolveEnvironment(env))
            ?.executable.uri;
        if (!executable) {
          yield* code.window.showErrorMessage(
            `No Python executable was found for ${env.path}.`,
          );
          return;
        }
        yield* notebooks
          .run(cells, {
            pythonExecutable: executable.fsPath,
            controllerId: controller.id,
          })
          .pipe(
            Effect.catch((error) =>
              code.window.showErrorMessage(error.message),
            ),
          );
      }),
    );
});

/** Registers controllers for known environments and tracks additions and removals until the scope closes. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const python = yield* PythonExtension.Service;
    const scope = yield* Effect.scope;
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
        if (controllerScopes.has(env.path)) continue;
        const controllerScope = yield* Scope.fork(scope);
        yield* registerController(env).pipe(Scope.provide(controllerScope));
        controllerScopes.set(env.path, controllerScope);
      }
    });
    yield* refreshControllers();
    yield* changes.pipe(
      Stream.runForEach(refreshControllers),
      Effect.forkScoped,
    );
  }),
);
