/**
 * Shares incremental Python analysis among readers of one open notebook.
 *
 * @module
 */
import { Deferred, Effect, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import type * as vscode from "vscode";

import * as MarimoLibrary from "../../wasm/MarimoLibrary.ts";
import type * as Notebook from "./Notebook.ts";

type Cells = Notebook.Model["cells"];

/** Pairs findings with the exact cell sources and versions they describe. */
export interface Snapshot {
  readonly cells: Cells;
  readonly analysis: typeof MarimoLibrary.Analysis.Type;
}

function sameSources(previous: Cells, next: Cells) {
  return (
    previous === next ||
    (previous.length === next.length &&
      next.every(({ cell, id, version, metadata }, index) => {
        const before = previous[index];
        return (
          before.cell === cell &&
          before.id === id &&
          before.version === version &&
          before.metadata.name === metadata.name
        );
      }))
  );
}

/** Starts on first subscription and releases the Python cache when the last reader leaves. */
export const share = Effect.fnUntraced(function* (
  document: vscode.NotebookDocument,
  changes: Stream.Stream<Notebook.Model>,
) {
  const library = yield* MarimoLibrary.Service;
  const shared = yield* Stream.unwrap(
    Effect.gen(function* () {
      // A reopen or a new subscription can overlap cleanup for the same URI.
      const key = SecureRandom.uuidV4Unsafe();
      yield* Effect.addFinalizer(() =>
        library.ReleaseAnalysis(key).pipe(Effect.ignore({ log: true })),
      );
      return changes.pipe(
        Stream.map((model) => model.cells),
        Stream.changesWith(sameSources),
        // Start immediately. While analysis runs, keep only the latest edit.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.filter(() => !document.isClosed),
        Stream.mapEffect(
          Effect.fnUntraced(function* (cells) {
            const analysis = yield* library.Analyze({
              key,
              cells: cells.map(({ id, code, metadata }) => ({
                id,
                code,
                name: typeof metadata.name === "string" ? metadata.name : "_",
              })),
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
