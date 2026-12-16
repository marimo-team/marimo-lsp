/**
 * Converts between marimo Python source and VS Code notebook cells.
 *
 * @module
 *
 * Saving preserves cell names and configuration, the app configuration,
 * and the file header. The host keeps cell IDs across editor lifetimes.
 */
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Layer, Schema } from "effect";
import type * as vscode from "vscode";

import {
  BUNDLED_MARIMO_VERSION,
  LanguageId,
  NOTEBOOK_TYPE,
} from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";

const decodeNotebook = Schema.decodeUnknownEffect(MarimoTools.Notebook);

/** Registers the marimo notebook serializer for the lifetime of the scope. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const tools = yield* MarimoTools.Service;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let loadId = 0;

    const deserialize = Effect.fn("Serializer.deserialize")(function* (
      content: Uint8Array,
    ) {
      const { setup, cells, ...metadata } = yield* tools.decode(
        decoder.decode(content),
      );
      const marimoLoadId = ++loadId;
      const inputs = cells.map(({ code: source, ...cellMetadata }) => {
        const cell = new code.NotebookCellData(
          code.NotebookCellKind.Code,
          source,
          LanguageId.Python,
        );
        cell.metadata = { ...cellMetadata, marimoLoadId };
        return cell;
      });
      if (setup) {
        const cell = new code.NotebookCellData(
          code.NotebookCellKind.Code,
          setup.code,
          LanguageId.Python,
        );
        cell.metadata = {
          isSetup: true,
          name: "setup",
          config: { hide_code: setup.hide_code ?? false },
          marimoLoadId,
        };
        inputs.unshift(cell);
      }
      const data = new code.NotebookData(inputs);
      data.metadata = { ...metadata, marimoLoadId };
      return data;
    });

    const serialize = Effect.fn("Serializer.serialize")(function* (
      data: vscode.NotebookData,
    ) {
      // A regular cell can also be named "setup". Only the block gets this marker.
      const setup = data.cells.find((cell) => cell.metadata?.isSetup);
      const notebook = yield* decodeNotebook({
        app_config: {},
        header: null,
        ...data.metadata,
        ...(setup && {
          setup: {
            code: setup.value,
            hide_code: setup.metadata?.config?.hide_code ?? false,
          },
        }),
        cells: data.cells
          .filter((cell) => cell !== setup)
          .map((cell) => ({
            ...cell.metadata,
            code: cell.value,
          })),
      });
      const source = yield* tools.encode(notebook, {
        generatedWith: BUNDLED_MARIMO_VERSION,
      });
      return encoder.encode(source);
    });

    yield* code.workspace.registerNotebookSerializer(
      NOTEBOOK_TYPE,
      { deserialize, serialize },
      {
        transientOutputs: true,
        transientCellMetadata: { marimoLoadId: true },
        transientDocumentMetadata: { marimoLoadId: true },
      },
    );
  }),
);
