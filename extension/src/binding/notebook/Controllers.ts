/**
 * Registers a notebook controller for each Python environment.
 *
 * @module
 *
 * Selecting a controller subscribes it to that document's results. The next
 * run starts or reuses the kernel for the selected environment.
 */
import * as NodePath from "node:path";

import type * as py from "@vscode/python-extension";
import {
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
import { acquireDisposable } from "../../lib/acquireDisposable.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as PythonExtension from "../../python/PythonExtension.ts";
import * as CellOutputs from "./CellOutputs.ts";
import * as OpenNotebooks from "./OpenNotebooks.ts";

const registerController = Effect.fnUntraced(function* (env: py.Environment) {
  const code = yield* VsCode.Service;
  const notebooks = yield* OpenNotebooks.Service;
  const python = yield* PythonExtension.Service;
  const context = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);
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
  const resolveTarget = Effect.gen(function* () {
    const executable =
      env.executable.uri ??
      Option.getOrUndefined(yield* python.resolveEnvironment(env))?.executable
        .uri;
    return (
      executable && {
        pythonExecutable: executable.fsPath,
        controllerId: controller.id,
      }
    );
  });
  const outputSubscriptions = yield* FiberMap.make<
    vscode.NotebookDocument,
    void,
    never
  >();
  yield* acquireDisposable(() =>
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
    runPromise(notebooks.interrupt(document));
  controller.executeHandler = (cells) =>
    runPromise(
      Effect.gen(function* () {
        const target = yield* resolveTarget;
        if (!target) {
          yield* code.window.showErrorMessage(
            `No Python executable was found for ${env.path}.`,
          );
          return;
        }
        yield* notebooks
          .run(cells, target)
          .pipe(
            Effect.catch((error) =>
              code.window.showErrorMessage(error.message),
            ),
          );
      }),
    );
});

/** Keeps the registered controllers in sync with Python environment discovery for this window. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const python = yield* PythonExtension.Service;
    const scope = yield* Effect.scope;
    const controllerScopes = new Map<string, Scope.Closeable>();
    const changes = yield* python.subscribeEnvironmentChanges;
    const refresh = Effect.fnUntraced(function* () {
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
    yield* refresh();
    yield* changes.pipe(Stream.runForEach(refresh), Effect.forkScoped);
  }),
);
