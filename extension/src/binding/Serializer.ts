/**
 * Presents marimo source as editable Python cells. Metadata carries the
 * parts of the file that VS Code's cell text cannot represent.
 */
import { Effect, Layer, Schema } from "effect";
import type * as vscode from "vscode";

import * as NotebookCodec from "../codec/NotebookCodec.ts";
import { LanguageId, NOTEBOOK_TYPE } from "../constants.ts";
import * as VsCode from "../platform/VsCode.ts";

const readNotebook = Schema.decodeUnknownEffect(NotebookCodec.Notebook);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const codec = yield* NotebookCodec.Service;
    const run = Effect.runPromiseWith(yield* Effect.context());
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    const deserialize = Effect.fn("Serializer.deserialize")(function* (
      content: Uint8Array,
    ) {
      const { cells, ...metadata } = yield* codec.decode(
        decoder.decode(content),
      );
      const data = new code.NotebookData(
        cells.map(({ code: source, ...cellMetadata }) => {
          const cell = new code.NotebookCellData(
            code.NotebookCellKind.Code,
            source,
            LanguageId.Python,
          );
          cell.metadata = cellMetadata;
          return cell;
        }),
      );
      data.metadata = metadata;
      return data;
    });

    const serialize = Effect.fn("Serializer.serialize")(function* (
      data: vscode.NotebookData,
    ) {
      const notebook = yield* readNotebook({
        app_config: {},
        header: null,
        ...data.metadata,
        cells: data.cells.map((cell, index) => ({
          // A freshly inserted cell has no metadata. The writer only needs
          // an id in its input model. Python notebook files do not store it.
          id: `new${index}`,
          ...cell.metadata,
          code: cell.value,
        })),
      });
      return encoder.encode(yield* codec.encode(notebook));
    });

    yield* code.workspace.registerNotebookSerializer(
      NOTEBOOK_TYPE,
      {
        deserializeNotebook: (content) => run(deserialize(content)),
        serializeNotebook: (data) => run(serialize(data)),
      },
      { transientOutputs: true },
    );
  }),
);
