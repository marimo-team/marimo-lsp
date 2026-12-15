/**
 * Shares incremental Python analysis among readers of one open notebook.
 *
 * @module
 */
import * as MarimoTools from "@marimo-team/tools";
import { Deferred, Effect, Stream } from "effect";
import type * as vscode from "vscode";

import type * as Notebook from "./Notebook.ts";

type Cells = Notebook.Model["cells"];

/** Pairs findings with the exact cell sources and versions they describe. */
export interface Snapshot {
  readonly cells: Cells;
  readonly analysis: MarimoTools.Analysis;
}

function sameSources(previous: Cells, next: Cells) {
  return (
    previous === next ||
    (previous.length === next.length &&
      next.every(({ cell, id, version }, index) => {
        const before = previous[index];
        return (
          before.cell === cell && before.id === id && before.version === version
        );
      }))
  );
}

/** Starts on first subscription and releases the analyzer when the last reader leaves. */
export const share = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  changes: Stream.Stream<Notebook.Model>,
) {
  const tools = yield* MarimoTools.Service;
  const shared = yield* Stream.unwrap(
    Effect.gen(function* () {
      const analyzer = yield* tools.makeAnalyzer;
      return changes.pipe(
        Stream.map((model) => model.cells),
        Stream.changesWith(sameSources),
        // Start immediately. While analysis runs, keep only the latest edit.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.filter(() => !document.isClosed),
        Stream.mapEffect(
          Effect.fnUntraced(function* (cells) {
            const setup = cells.find((cell) => cell.id === "setup");
            const analysis = yield* analyzer.update({
              ...(setup && { setup: { id: setup.id, code: setup.code } }),
              cells: cells
                .filter((cell) => cell !== setup)
                .map(({ id, code }) => ({ id, code })),
            });
            return { cells, analysis } satisfies Snapshot;
          }),
        ),
      );
    }),
  ).pipe(Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }));

  // End readers normally before the document scope shuts down the shared stream.
  const closed = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));

  // Both a delayed result and the value replayed to a new reader can be stale.
  return shared.pipe(
    Stream.interruptWhen(Deferred.await(closed)),
    Stream.filter((snapshot) => isCurrent(document, snapshot)),
  );
});

/**
 * Returns whether the notebook is open and its analysis inputs still match the snapshot.
 *
 * The same cells must appear in the same order with unchanged source versions
 * and names. Output changes alone leave the analysis valid.
 */
export function isCurrent(
  notebook: vscode.NotebookDocument,
  snapshot: Snapshot,
): boolean {
  return (
    !notebook.isClosed &&
    notebook.cellCount === snapshot.cells.length &&
    snapshot.cells.every((cellSnapshot, index) => {
      const cell = notebook.cellAt(index);
      return (
        cell === cellSnapshot.cell &&
        cell.document.version === cellSnapshot.version &&
        cell.metadata.name === cellSnapshot.metadata.name
      );
    })
  );
}
