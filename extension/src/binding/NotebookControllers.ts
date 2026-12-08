/** One controller per Python environment. Its selection owns the cell output subscription. */
import * as NodePath from "node:path";

import type * as py from "@vscode/python-extension";
import { Effect, Exit, Fiber, Layer, Option, Scope, Stream } from "effect";
import type * as vscode from "vscode";

import { LanguageId, NOTEBOOK_TYPE } from "../constants.ts";
import { acquireDisposable } from "../lib/acquireDisposable.ts";
import * as VsCode from "../platform/VsCode.ts";
import * as PythonExtension from "../python/PythonExtension.ts";
import * as CellResults from "./CellResults.ts";
import * as NotebookSessions from "./NotebookSessions.ts";

const register = Effect.fnUntraced(function* (env: py.Environment) {
  const code = yield* VsCode.Service;
  const hosts = yield* NotebookSessions.Service;
  const python = yield* PythonExtension.Service;
  const scope = yield* Effect.scope;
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
  const readers = new Map<vscode.NotebookDocument, Fiber.Fiber<void>>();
  const watch = Effect.fnUntraced(function* (
    document: vscode.NotebookDocument,
  ) {
    if (readers.has(document)) return;
    const fiber = yield* CellResults.follow(
      code,
      controller,
      hosts.subscribe(document),
    ).pipe(Effect.forkIn(scope));
    readers.set(document, fiber);
    fiber.addObserver(() => {
      if (readers.get(document) === fiber) readers.delete(document);
    });
  });
  yield* acquireDisposable(() =>
    controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
      if (selected) runFork(watch(notebook));
      else {
        const fiber = readers.get(notebook);
        readers.delete(notebook);
        if (fiber) runFork(Fiber.interrupt(fiber));
      }
    }),
  );
  controller.interruptHandler = (document) =>
    runPromise(hosts.interrupt(document));
  controller.executeHandler = (cells, document) =>
    runPromise(
      Effect.gen(function* () {
        yield* watch(document);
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
        yield* hosts
          .run(cells, { pythonExecutable: executable.fsPath })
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
