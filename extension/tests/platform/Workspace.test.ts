import { expect, it, vi } from "@effect/vitest";
import { Deferred, Effect } from "effect";
import type * as vscode from "vscode";

import * as Workspace from "../../src/platform/Workspace.ts";
import { EventEmitter, makeNotebookEditor } from "../fake/VsCode.ts";

it.effect(
  "buffers edits during setup, skips output changes and opens each document once",
  () =>
    Effect.gen(function* () {
      const { notebook } = makeNotebookEditor("/test/a.py", {
        data: { cells: [{ kind: 2, languageId: "python", value: "1" }] },
      });
      const opens = new EventEmitter<vscode.NotebookDocument>();
      const changes = new EventEmitter<vscode.NotebookDocumentChangeEvent>();
      const closes = new EventEmitter<vscode.NotebookDocument>();
      const seen: string[] = [];
      const done = yield* Deferred.make<void>();
      const watch = Workspace.makeWatchNotebooks({
        onDidOpenNotebookDocument: opens.event,
        onDidChangeNotebookDocument: changes.event,
        onDidCloseNotebookDocument: closes.event,
        get notebookDocuments() {
          opens.fire(notebook);
          const event = {
            notebook,
            contentChanges: [],
            metadata: undefined,
            cellChanges: [],
          };
          changes.fire({
            ...event,
            cellChanges: [
              {
                cell: notebook.cellAt(0),
                outputs: [],
                document: undefined,
                metadata: undefined,
                executionSummary: undefined,
              },
            ],
          });
          changes.fire({ ...event, metadata: {} });
          closes.fire(notebook);
          return [notebook];
        },
      });
      yield* watch(notebook.notebookType, {
        opened: () =>
          Effect.sync(() => {
            seen.push("opened");
          }),
        changed: () =>
          Effect.sync(() => {
            seen.push("changed");
          }),
        closed: () =>
          Effect.gen(function* () {
            seen.push("closed");
            yield* Deferred.succeed(done, undefined);
          }),
      });
      expect(seen[0]).toBe("opened");
      yield* Deferred.await(done);
      expect(seen).toEqual(["opened", "changed", "closed"]);
    }),
);

it.effect(
  "interrupts a pending deserialize and releases the cancellation listener",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const serializer = yield* Workspace.makeNotebookSerializer({
        deserialize: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        serialize: () => Effect.succeed(new Uint8Array()),
      });
      const dispose = vi.fn();
      let cancel: (() => void) | undefined;
      const pending = Promise.resolve(
        serializer.deserializeNotebook(new Uint8Array(), {
          isCancellationRequested: false,
          onCancellationRequested(listener) {
            cancel = () => listener(undefined);
            return { dispose };
          },
        }),
      );
      const rejected = expect(pending).rejects.toMatchObject({
        name: "Canceled",
        message: "Canceled",
      });
      yield* Deferred.await(started);
      cancel?.();
      yield* Effect.promise(() => rejected);
      expect(dispose).toHaveBeenCalledOnce();
    }),
);
