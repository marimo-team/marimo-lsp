/**
 * One notebook controller per Python environment, as clients of the host.
 *
 * A controller holds no execution state. Run validates the environment,
 * tells the host where the kernel runs, starts the notebook's runtime if it
 * has none, and asks the host to run the cells; what happens next reaches
 * VS Code through the notebook stream, which `Executions` draws. The host
 * refuses a run while the runtime starts, so Run waits for it. Selecting
 * another environment stops the runtime, so the next run starts in it.
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import type * as py from "@vscode/python-extension";
import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  PubSub,
  Stream,
} from "effect";
import type * as vscode from "vscode";

import * as Config from "../config/Config.ts";
import { resolveNotebookFileRoot } from "../config/NotebookFileRoot.ts";
import { NOTEBOOK_TYPE } from "../constants.ts";
import * as Bridge from "../host/Bridge.ts";
import * as Client from "../host/Client.ts";
import { formatControllerLabel } from "../lib/formatControllerLabel.ts";
import * as VsCode from "../platform/VsCode.ts";
import * as EnvironmentValidator from "../python/EnvironmentValidator.ts";
import * as PythonExtension from "../python/PythonExtension.ts";
import * as Mirror from "./Mirror.ts";

type Controller = Omit<vscode.NotebookController, "dispose">;

export interface Interface {
  /** The controller VS Code selected for `document`, if it is one of these. */
  readonly selected: (
    document: vscode.NotebookDocument,
  ) => Option.Option<Controller>;
  /** Each notebook whose selected controller changed. */
  readonly selections: Stream.Stream<vscode.NotebookDocument>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Controllers",
) {}

/** A new request, which the host must not mistake for a retry. */
const key = () => ({ idempotencyKey: crypto.randomUUID() });

/** A failure's text: a problem's detail, or an error's message. */
const describe = (failure: unknown) => {
  if (typeof failure === "object" && failure !== null) {
    if ("detail" in failure && typeof failure.detail === "string") {
      return failure.detail;
    }
    if ("message" in failure && typeof failure.message === "string") {
      return failure.message;
    }
  }
  return String(failure);
};

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const config = yield* Config.Service;
    const python = yield* PythonExtension.Service;
    const validator = yield* EnvironmentValidator.Service;
    const bridge = yield* Bridge.Service;
    const client = yield* Client.Service;
    const mirror = yield* Mirror.Service;
    const runFork = Effect.runForkWith(yield* Effect.context());

    const selections = yield* PubSub.unbounded<vscode.NotebookDocument>();
    const chosen = new WeakMap<vscode.NotebookDocument, Controller>();
    const controllers = new Map<string, Controller>();

    const environment = Effect.fn("Controllers.environment")(function* (
      notebookId: string,
      document: vscode.NotebookDocument,
      env: py.Environment,
    ) {
      const valid = yield* validator.validate(env);
      const root = yield* resolveNotebookFileRoot({
        configuredValue: yield* config.notebookFileRoot(document.uri),
        notebookUri: document.uri,
        workspaceFolders: yield* code.workspace.getWorkspaceFolders,
      });
      yield* bridge.setEnvironment(notebookId, {
        executable: valid.executable,
        working_directory: root.path,
      });
    });

    const execute = Effect.fn("Controllers.execute")(function* (
      cells: ReadonlyArray<vscode.NotebookCell>,
      document: vscode.NotebookDocument,
      env: py.Environment,
    ) {
      const notebookId = Option.getOrUndefined(mirror.idOf(document));
      if (notebookId === undefined) return;
      yield* environment(notebookId, document, env);
      yield* mirror.sync(document);
      const params = { notebookId: Schemas.NotebookId.make(notebookId) };
      const started = yield* client.Notebook.start({
        params,
        headers: key(),
        payload: {},
      });
      yield* Client.ready(params.notebookId, started.body).pipe(
        Effect.provideService(Client.Service, client),
      );
      const order = mirror.cellIds(document);
      const requested = cells.map((cell) => ({
        id: Schemas.CellId.make(order[cell.index]),
      }));
      if (!Arr.isReadonlyArrayNonEmpty(requested)) return;
      yield* client.Notebook.run({
        params,
        headers: key(),
        payload: { cells: requested },
      });
    });

    const interrupt = Effect.fn("Controllers.interrupt")(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebookId = Option.getOrUndefined(mirror.idOf(document));
      if (notebookId === undefined) return;
      yield* client.Notebook.interrupt({
        params: { notebookId: Schemas.NotebookId.make(notebookId) },
        headers: key(),
      });
    });

    const stop = Effect.fn("Controllers.stop")(function* (
      document: vscode.NotebookDocument,
    ) {
      const notebookId = Option.getOrUndefined(mirror.idOf(document));
      if (notebookId === undefined) return;
      yield* client.Notebook.stop({
        params: { notebookId: Schemas.NotebookId.make(notebookId) },
        headers: key(),
      }).pipe(Effect.ignore);
    });

    const report = (action: string) =>
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logError(`Could not ${action}`, cause);
          const failure = cause.reasons.find(
            (reason) => reason._tag === "Fail",
          );
          yield* code.window.showErrorMessage(
            failure === undefined
              ? `marimo could not ${action}. See the marimo logs for details.`
              : `marimo could not ${action}: ${describe(failure.error)}`,
          );
        }),
      );

    const create = Effect.fn("Controllers.create")(function* (
      env: py.Environment,
    ) {
      if (controllers.has(env.id)) return;
      const controller = yield* code.notebooks.createNotebookController(
        // The id the previous extension gave it, so saved selections still hold.
        `marimo-${env.path}`,
        NOTEBOOK_TYPE,
        formatControllerLabel(code, env),
      );
      controllers.set(env.id, controller);
      controller.description = env.path;
      controller.supportedLanguages = ["python"];
      controller.executeHandler = (cells, document) => {
        runFork(execute(cells, document, env).pipe(report("run the cells")));
      };
      controller.interruptHandler = (document) => {
        runFork(interrupt(document).pipe(report("interrupt the kernel")));
      };
      controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
        const previous = chosen.get(notebook);
        if (selected) chosen.set(notebook, controller);
        else if (previous === controller) chosen.delete(notebook);
        if (selected && previous !== undefined && previous !== controller) {
          runFork(stop(notebook));
        }
        PubSub.publishUnsafe(selections, notebook);
      });
    });

    for (const env of yield* python.knownEnvironments) yield* create(env);
    yield* python.environmentChanges.pipe(
      Stream.runForEach((event) =>
        event.type === "add" ? create(event.env) : Effect.void,
      ),
      Effect.forkScoped,
    );

    return Service.of({
      selected: (document) => Option.fromNullishOr(chosen.get(document)),
      selections: Stream.fromPubSub(selections),
    });
  }),
);
