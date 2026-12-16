/**
 * Offers to open marimo Python source in the notebook editor.
 * @module
 */
import * as MarimoTools from "@marimo-team/tools";
import { Effect, Layer, Schema, Stream } from "effect";

import type { CommandRpc } from "../../commands/Protocol.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as Host from "./Host.ts";

const pythonFile = { scheme: "file", language: "python" };

// The serializer handles full Python parsing when the user opens the notebook.
const declaration =
  /^app[ \t]*(?::[^=\r\n]+)?=[ \t(]*(\p{ID_Continue}+)[ \t)]*\.[ \t]*App[ \t]*\(/mu;
const aliasedImport = /^import[ \t]+marimo[ \t]+as[ \t]+(\p{ID_Continue}+)/mu;

function findDeclaration(text: string) {
  const match = declaration.exec(text);
  if (!match || match[1] === "marimo") return match;
  const alias = aliasedImport.exec(text.slice(0, match.index));
  return alias?.[1] === match[1] ? match : null;
}

/** Shows a CodeLens at the app declaration and a title action for each matching editor. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const tools = yield* MarimoTools.Service;
    const host = yield* Host.Service;
    const sources = yield* VsCode.createContextKey(
      "marimo.notebookSources",
      Schema.Array(VsCode.Schema.Uri),
    );

    yield* code.languages.registerCodeLensProvider(pythonFile, {
      provideCodeLenses(document) {
        const match = findDeclaration(document.getText());
        if (!match) {
          return [];
        }

        const position = document.positionAt(match.index);
        return [
          {
            range: new code.Range(position, position),
            isResolved: true,
            command: {
              command:
                "marimo.openAsMarimoNotebook" satisfies CommandRpc["_tag"],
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
              findDeclaration(document.getText()),
          )
          // VS Code translates URI objects to the correct scheme on remote hosts.
          .map((document) => document.uri),
      ),
      Stream.changes,
      Stream.tap((uris) =>
        sources.set(uris).pipe(Effect.ignore({ log: true })),
      ),
      Stream.filter((uris) => uris.length > 0),
      Stream.tap((uris) =>
        Effect.forEach(uris, host.registerNotebook, { discard: true }),
      ),
      Stream.runForEach(() => tools.preload.pipe(Effect.ignore({ log: true }))),
      Effect.forkScoped,
    );
  }),
);
