/**
 * Draws each open notebook's host stream as VS Code cell executions.
 *
 * Every open notebook is followed on `/notebooks/<id>/events` through the
 * host client, as any other client would follow it. Its events fold into
 * `NotebookState`, and once the stream has caught up, each change to the
 * model is drawn: a cell's latest execution becomes a VS Code execution of
 * the selected controller, queued, then started, its outputs replaced as
 * they change, and ended as the host completed it.
 *
 * VS Code's executions are handles that only start and end, so drawing
 * keeps one per cell, keyed by the host's execution id, as a view keeps
 * its nodes. A completed execution whose outputs change again, or one the
 * snapshot reports when a notebook opens, is drawn as a brief execution
 * that starts and ends at once.
 *
 * A notebook with no selected controller is not drawn until one is chosen.
 * After a reconnect the stream starts again from a snapshot.
 */
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Effect,
  FiberMap,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";
import type * as vscode from "vscode";

import * as Client from "../host/Client.ts";
import * as VsCode from "../platform/VsCode.ts";
import * as Controllers from "./Controllers.ts";
import * as Mirror from "./Mirror.ts";
import * as NotebookState from "./NotebookState.ts";
import { type Output, outputsOf } from "./Outputs.ts";

interface Drawn {
  readonly executionId: string;
  handle: vscode.NotebookCellExecution | undefined;
  started: boolean;
  ended: boolean;
  drawn: string;
}

const timeOf = (timestamp: string | null | undefined) =>
  timestamp ? Date.parse(timestamp) : Date.now();

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const client = yield* Client.Service;
    const mirror = yield* Mirror.Service;
    const controllers = yield* Controllers.Service;

    const toVsCode = (outputs: ReadonlyArray<Output>) =>
      outputs.map(
        (items) =>
          new code.NotebookCellOutput(
            items.map(
              (item) => new code.NotebookCellOutputItem(item.data, item.mime),
            ),
          ),
      );

    /** Draws one notebook's model, keeping `drawn` as the handles it holds. */
    const draw = Effect.fn("Executions.draw")(function* (
      document: vscode.NotebookDocument,
      model: NotebookState.Model,
      drawn: Map<string, Drawn>,
    ) {
      const controller = controllers.selected(document);
      if (Option.isNone(controller)) return;
      const views = NotebookState.cellViews(model);
      const order = mirror.cellIds(document);
      const cells = new Map(
        document.getCells().map((cell, index) => [order[index], cell]),
      );
      const indexOf = (cellId: string) => cells.get(cellId)?.index;

      for (const [cellId, entry] of drawn) {
        if (views.has(cellId)) continue;
        if (entry.handle !== undefined && !entry.ended)
          entry.handle.end(undefined);
        drawn.delete(cellId);
      }

      for (const [cellId, view] of views) {
        const cell = cells.get(cellId);
        if (cell === undefined) continue;
        let entry = drawn.get(cellId);
        if (entry?.executionId !== view.execution.id) {
          if (entry?.handle !== undefined && !entry.ended)
            entry.handle.end(undefined);
          entry = {
            executionId: view.execution.id,
            handle: undefined,
            started: false,
            ended: false,
            drawn: "",
          };
          drawn.set(cellId, entry);
        }
        const outputs = outputsOf(view, indexOf);
        const fingerprint = JSON.stringify(
          outputs.map((output) =>
            output.map((item) => [item.mime, Array.from(item.data)]),
          ),
        );
        const state = view.execution.state;
        const success =
          state.status === "completed"
            ? state.outcome.kind === "succeeded"
              ? true
              : state.outcome.kind === "failed"
                ? false
                : undefined
            : undefined;

        if (entry.ended) {
          if (entry.drawn === fingerprint) continue;
          entry.ended = false;
          entry.started = false;
          entry.handle = undefined;
        }
        if (entry.handle === undefined) {
          // VS Code refuses when the cell's notebook has another controller.
          const created = yield* Effect.try(() =>
            controller.value.createNotebookCellExecution(cell),
          ).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Could not draw an execution").pipe(
                Effect.annotateLogs({ cellId, cause: String(cause) }),
              ),
            ),
            Effect.option,
          );
          if (Option.isNone(created)) continue;
          entry.handle = created.value;
        }
        const handle = entry.handle;
        if (state.status !== "queued" && !entry.started) {
          handle.start(timeOf(state.started_at));
          entry.started = true;
        }
        if (entry.started && entry.drawn !== fingerprint) {
          yield* Effect.promise(() => handle.replaceOutput(toVsCode(outputs)));
          entry.drawn = fingerprint;
        }
        if (state.status === "completed") {
          handle.end(success, timeOf(state.completed_at));
          entry.ended = true;
        }
      }
    });

    /** Follows one notebook's stream until it ends. */
    const follow = Effect.fn("Executions.follow")(function* (
      notebookId: string,
      document: vscode.NotebookDocument,
      drawn: Map<string, Drawn>,
    ) {
      let model = NotebookState.empty;
      const events = yield* client.Notebook.events({
        params: { notebookId: Schemas.NotebookId.make(notebookId) },
        query: {},
        headers: { attachmentKind: "editor", attachmentName: "VS Code" },
      });
      const redraws = controllers.selections.pipe(
        Stream.filter((selected) => selected === document),
        Stream.map(() => undefined),
      );
      yield* Stream.merge(events, redraws).pipe(
        Stream.runForEach((event) => {
          if (event !== undefined) {
            const message = NotebookState.messageOf(event);
            if (message === undefined) return Effect.void;
            model = NotebookState.update(model, message);
          }
          return model.synced ? draw(document, model, drawn) : Effect.void;
        }),
      );
    });

    /** Follows a notebook for as long as it is open, reconnecting as needed. */
    const followed = (
      notebookId: string,
      document: vscode.NotebookDocument,
    ) => {
      const drawn = new Map<string, Drawn>();
      return follow(notebookId, document, drawn).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The notebook stream ended", cause),
        ),
        Effect.andThen(Effect.sleep("1 second")),
        Effect.forever,
        Effect.annotateLogs({ notebookId }),
      );
    };

    const fibers = yield* FiberMap.make<string>();
    yield* SubscriptionRef.changes(mirror.notebooks).pipe(
      Stream.runForEach((notebooks) =>
        Effect.gen(function* () {
          for (const [id] of Array.from(fibers)) {
            if (!notebooks.has(id)) yield* FiberMap.remove(fibers, id);
          }
          for (const [id, document] of notebooks) {
            yield* FiberMap.run(fibers, id, followed(id, document), {
              onlyIfMissing: true,
            });
          }
        }),
      ),
      Effect.forkScoped,
    );
  }),
);
