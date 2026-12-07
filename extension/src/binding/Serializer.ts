/**
 * Reads and writes marimo notebook files with marimo's own parser and
 * writer, which run in the same Pyodide instance as the host. A file this
 * extension saves is byte for byte the file marimo would save.
 *
 * Each cell keeps marimo's id, name and config in its metadata, and the
 * notebook keeps its app config and header, so a save writes back what was
 * read. The ids are the ones a marimo session gives the same file.
 *
 * Outputs are transient: they belong to the host, and reach VS Code from its
 * stream.
 */
import { Effect, Layer, Option, Schema } from "effect";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../constants.ts";
import * as Bridge from "../host/Bridge.ts";
import * as Constants from "../platform/Constants.ts";
import * as VsCode from "../platform/VsCode.ts";

/** What a cell keeps in its metadata. */
export const CellMetadata = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  config: Schema.Record(Schema.String, Schema.Unknown),
});
export type CellMetadata = typeof CellMetadata.Type;

/** What a notebook keeps in its metadata. */
export const NotebookMetadata = Schema.Struct({
  app_config: Schema.Record(Schema.String, Schema.Unknown),
  header: Schema.NullOr(Schema.String),
});

const decodeCellMetadata = Schema.decodeUnknownOption(CellMetadata);
const decodeNotebookMetadata = Schema.decodeUnknownOption(NotebookMetadata);

/** The marimo cell a VS Code cell's metadata records, if any. */
export const cellMetadata = (metadata: unknown) => decodeCellMetadata(metadata);

/** The app config and header a notebook's metadata records. */
export const notebookMetadata = (metadata: unknown) =>
  Option.getOrElse(decodeNotebookMetadata(metadata), () => ({
    app_config: {},
    header: null,
  }));

// The serializer is not told the file's name. marimo reads only its suffix,
// and every file this serializer opens is Python.
const FILENAME = "notebook.py";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const bridge = yield* Bridge.Service;
    const { LanguageId } = yield* Constants.Service;
    const run = Effect.runPromiseWith(yield* Effect.context());
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    const deserialize = Effect.fn("Serializer.deserialize")(function* (
      content: Uint8Array,
    ) {
      const file = yield* bridge.decode(decoder.decode(content), FILENAME);
      const data = new code.NotebookData(
        file.cells.map((cell) => {
          const item = new code.NotebookCellData(
            code.NotebookCellKind.Code,
            cell.code,
            LanguageId.Python,
          );
          item.metadata = {
            id: cell.id,
            name: cell.name,
            config: cell.config,
          } satisfies CellMetadata;
          return item;
        }),
      );
      data.metadata = { app_config: file.app_config, header: file.header };
      return data;
    });

    const serialize = Effect.fn("Serializer.serialize")(function* (
      data: vscode.NotebookData,
    ) {
      const { app_config, header } = notebookMetadata(data.metadata);
      const source = yield* bridge.encode(
        {
          cells: data.cells.map((cell, index) => {
            const { id, name, config } = Option.getOrElse(
              cellMetadata(cell.metadata),
              // The file does not store ids, so a new cell needs none here.
              () => ({ id: `new${index}`, name: "_", config: {} }),
            );
            return { id, code: cell.value, name, config };
          }),
          app_config,
          header,
        },
        FILENAME,
      );
      return encoder.encode(source);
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
