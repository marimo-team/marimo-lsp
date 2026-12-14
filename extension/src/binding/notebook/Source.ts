/**
 * Offers to open marimo Python source in the notebook editor.
 * @module
 */
import { Effect, Layer, Schema, Stream } from "effect";

import { commandId } from "../../commands.ts";
import { MarimoCommands } from "../../commands/MarimoCommands.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as MarimoLibrary from "../../wasm/MarimoLibrary.ts";

const pythonFile = { scheme: "file", language: "python" };

// Match a top-level assignment, including `app: marimo.App = marimo.App(...)`.
// The serializer handles parsing if the user opens the notebook.
const declaration = /^app[ \t]*(?::[^=\r\n]+)?=[ \t]*marimo\.App\(/m;

/** Shows a CodeLens at the app declaration and a title action for each matching editor. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const library = yield* MarimoLibrary.Service;
    const sources = yield* VsCode.createContextKey(
      "marimo.notebookSources",
      Schema.Array(VsCode.Schema.Uri),
    );

    yield* code.languages.registerCodeLensProvider(pythonFile, {
      provideCodeLenses(document) {
        const match = declaration.exec(document.getText());
        if (!match) {
          return [];
        }

        const position = document.positionAt(match.index);
        return [
          {
            range: new code.Range(position, position),
            isResolved: true,
            command: {
              command: commandId(MarimoCommands.openAsMarimoNotebook),
              title: "Open as marimo notebook",
              arguments: [document.uri],
            },
          },
        ];
      },
    });

    // A window can show both a notebook source and a regular Python file side by side.
    yield* code.window.visibleTextDocumentChanges.pipe(
      Stream.debounce("100 millis"),
      Stream.map((documents) =>
        documents
          .filter(
            (document) =>
              document.languageId === pythonFile.language &&
              document.uri.scheme === pythonFile.scheme &&
              declaration.test(document.getText()),
          )
          // VS Code translates URI objects to the correct scheme on remote hosts.
          .map((document) => document.uri),
      ),
      Stream.changes,
      Stream.tap((uris) =>
        sources.set(uris).pipe(Effect.ignore({ log: true })),
      ),
      Stream.filter((uris) => uris.length > 0),
      Stream.runForEach(() =>
        library.preload.pipe(Effect.ignore({ log: true })),
      ),
      Effect.forkScoped,
    );
  }),
);
