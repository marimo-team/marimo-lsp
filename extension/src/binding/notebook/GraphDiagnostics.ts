/**
 * Shows multiple definitions and dependency cycles as errors in the notebook.
 * @module
 */
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Layer, Stream } from "effect";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import type * as Analysis from "./Analysis.ts";
import * as OpenNotebooks from "./OpenNotebooks.ts";

/** Reports graph errors as the user edits, even before a kernel starts. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const notebooks = yield* OpenNotebooks.Service;
    const collection =
      yield* code.languages.createDiagnosticCollection("marimo");
    const scope = yield* Effect.scope;

    // A cycle involves the whole cell. Anchor it at the start when marimo
    // doesn't identify a particular definition.
    function toRange(range: typeof Schemas.Range.Type | null) {
      if (!range) {
        return new code.Range(0, 0, 0, 0);
      }
      return new code.Range(
        range.start.line,
        range.start.character,
        range.end.line,
        range.end.character,
      );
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
            severity: code.DiagnosticSeverity.Error,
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
    yield* code.workspace.watchNotebooks(NOTEBOOK_TYPE, {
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
