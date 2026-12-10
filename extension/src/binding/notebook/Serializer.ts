/**
 * Opens marimo source as mo-python cells. Cell metadata carries each cell's
 * ID, name, and config. Notebook metadata carries the app config and header.
 * VS Code treats outputs as transient when it saves the document.
 */
import { Effect, Layer, Schema } from "effect";
import type * as vscode from "vscode";

import { LanguageId, NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as MarimoLibrary from "../../wasm/MarimoLibrary.ts";

const decodeNotebook = Schema.decodeUnknownEffect(MarimoLibrary.Notebook);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const client = yield* MarimoLibrary.Service;
    const runPromise = Effect.runPromiseWith(yield* Effect.context());
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let loadId = 0;

    const deserialize = Effect.fn("Serializer.deserialize")(function* (
      content: Uint8Array,
    ) {
      const { cells, ...metadata } = yield* client.Decode(
        decoder.decode(content),
      );
      // One load can replace the cell objects of an already-open document.
      const marimoLoadId = ++loadId;
      const data = new code.NotebookData(
        cells.map(({ code: source, ...cellMetadata }) => {
          const cell = new code.NotebookCellData(
            code.NotebookCellKind.Code,
            source,
            LanguageId.Python,
          );
          cell.metadata = { ...cellMetadata, marimoLoadId };
          return cell;
        }),
      );
      data.metadata = { ...metadata, marimoLoadId };
      return data;
    });

    const serialize = Effect.fn("Serializer.serialize")(function* (
      data: vscode.NotebookData,
    ) {
      const notebook = yield* decodeNotebook({
        app_config: {},
        header: null,
        ...data.metadata,
        cells: data.cells.map((cell, index) => ({
          // Newly inserted cells need an ID for the codec. It is local to this
          // save because marimo assigns IDs when it opens Python source.
          id: `new${index}`,
          ...cell.metadata,
          code: cell.value,
        })),
      });
      return encoder.encode(yield* client.Encode(notebook));
    });

    yield* code.workspace.registerNotebookSerializer(
      NOTEBOOK_TYPE,
      {
        deserializeNotebook: (content) => runPromise(deserialize(content)),
        serializeNotebook: (data) => runPromise(serialize(data)),
      },
      {
        transientOutputs: true,
        transientCellMetadata: { marimoLoadId: true },
        transientDocumentMetadata: { marimoLoadId: true },
      },
    );
  }),
);
