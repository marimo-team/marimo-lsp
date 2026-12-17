/**
 * Shows multiple definitions and dependency cycles as errors in the notebook.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Layer, Stream } from "effect";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../constants.ts";
import type * as Analysis from "../notebook/Analysis.ts";
import * as OpenNotebooks from "../notebook/OpenNotebooks.ts";
import * as VsCode from "../platform/VsCode.ts";

/** Reports graph errors as the user edits, even before a kernel starts. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { DiagnosticSeverity, Range, languages, workspace } =
      yield* VsCode.Service;
    const notebooks = yield* OpenNotebooks.Service;
    const collection = yield* languages.createDiagnosticCollection("marimo");
    const scope = yield* Effect.scope;

    // marimo reports cycles on the whole cell, without a source range.
    function toRange(range: typeof Schemas.Range.Type | null) {
      if (!range) return new Range(0, 0, 0, 0);
      const { start, end } = range;
      return new Range(start.line, start.character, end.line, end.character);
    }

    const publish = Effect.fnUntraced(function* ({
      cells,
      analysis,
    }: Analysis.Snapshot) {
      const byId = Object.fromEntries(cells.map(({ id, cell }) => [id, cell]));
      for (const { id, cell } of cells) {
        const diagnostics: vscode.Diagnostic[] = [];
        for (const finding of analysis[id].diagnostics) {
          const { kind, source, message, range, related } = finding;
          const cycle = kind === "cycle-dependencies";
          if (!cycle && kind !== "multiple-definitions") {
            continue;
          }

          diagnostics.push({
            source,
            code: kind,
            severity: DiagnosticSeverity.Error,
            message,
            range: toRange(range),
            relatedInformation: related
              .filter((entry) => entry.cell_id !== id)
              .map((entry) => {
                const other = byId[entry.cell_id];
                return {
                  location: {
                    uri: other.document.uri,
                    range: toRange(entry.range),
                  },
                  message: cycle
                    ? `Cell ${other.index + 1} is part of this cycle`
                    : entry.message,
                };
              }),
          });
        }

        // Correcting one cell can clear errors in other cells.
        yield* collection.set(cell.document.uri, diagnostics);
      }
    });

    // The shared analysis stream includes edits and ends on notebook close.
    yield* workspace.watchNotebooks(NOTEBOOK_TYPE, {
      opened: (document) =>
        notebooks
          .observeAnalysis(document)
          .pipe(
            Stream.runForEach(publish),
            Effect.ignore({ log: true }),
            Effect.forkIn(scope),
            Effect.asVoid,
          ),
      changed: () => Effect.void,
      closed: () => Effect.void,
    });
  }),
);
