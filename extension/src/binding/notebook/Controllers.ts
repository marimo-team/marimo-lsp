/**
 * Registers a notebook controller for each Python environment.
 *
 * @module
 *
 * Selecting a controller subscribes it to the notebook's cell outputs.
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

const register = Effect.fnUntraced(function* (env: py.Environment) {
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
  const painters = yield* FiberMap.make<vscode.NotebookDocument, void, never>();
  yield* acquireDisposable(() =>
    controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
      const key = Equal.byReferenceUnsafe(notebook);
      if (selected) {
        runFork(
          FiberMap.run(
            painters,
            key,
            CellOutputs.follow(code, controller, notebooks.observe(notebook)),
          ),
        );
      } else {
        runFork(FiberMap.remove(painters, key));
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

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const python = yield* PythonExtension.Service;
    const scope = yield* Effect.scope;
    const handles = new Map<string, Scope.Closeable>();
    const changes = yield* python.subscribeEnvironmentChanges;
    const refresh = Effect.fnUntraced(function* () {
      const environments = yield* python.knownEnvironments;
      const paths = new Set(environments.map((env) => env.path));
      for (const [path, handle] of handles) {
        if (!paths.has(path)) {
          handles.delete(path);
          yield* Scope.close(handle, Exit.void);
        }
      }
      for (const env of environments) {
        if (handles.has(env.path)) continue;
        const handle = yield* Scope.fork(scope);
        yield* register(env).pipe(Scope.provide(handle));
        handles.set(env.path, handle);
      }
    });
    yield* refresh();
    yield* changes.pipe(Stream.runForEach(refresh), Effect.forkScoped);
  }),
);
