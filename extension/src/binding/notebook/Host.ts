/**
 * Connects a VS Code window to its in-memory notebook host.
 * @module
 *
 * A catalog listing contains metadata only. On first access the host reads
 * the open marimo notebook, its Python text buffer or the file, in that order.
 * A buffer with unsaved edits takes precedence. If both have edits, the host
 * reports a conflict and leaves the notebook unloaded so the caller can retry.
 *
 * VS Code owns file saves. The host advertises editing only.
 */
import * as NodePath from "node:path";

import { SqliteClient } from "@effect/sql-sqlite-node";
import { Catalog, Notebook, Session } from "@marimo-team/host";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import * as MarimoTools from "@marimo-team/tools";
import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../../constants.ts";
import * as VsCode from "../../platform/VsCode.ts";

const setupId = Schemas.CellId.make("setup");
const decodeEditor = Schema.decodeUnknownEffect(
  Schema.Struct({
    appConfig: Schemas.Document.fields.app_config,
    cells: Schema.Array(
      Schema.Struct({
        ...Schemas.CellInput.fields,
        id: Schema.optional(Schemas.CellId),
      }),
    ),
  }),
);

// Read the workspace directly. OpenNotebooks itself needs the host to attach.
const layerStorage = Layer.effect(
  Notebook.Storage,
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const tools = yield* MarimoTools.Service;
    const workspace = code.workspace;
    const decoder = new TextDecoder();

    const load = Effect.fn("Host.load")(
      function* (listing: typeof Schemas.Notebook.Type) {
        const notebook = (yield* workspace.getNotebookDocuments).find(
          (item) =>
            item.notebookType === NOTEBOOK_TYPE &&
            item.uri.toString() === listing.id,
        );
        const textBuffer = (yield* workspace.getTextDocuments).find(
          (item) => item.uri.toString() === listing.id,
        );
        if (notebook?.isDirty && textBuffer?.isDirty) {
          return yield* new Problems.ConflictProblem({
            detail:
              "The notebook and its Python source both have unsaved edits.",
          });
        }

        if (notebook && !textBuffer?.isDirty) {
          const cells = notebook.getCells();
          const setup = cells.find((cell) => cell.metadata.isSetup);
          const saved = !notebook.isDirty && !notebook.isUntitled;
          // Pasted metadata can carry another cell's ID. Only setup has a reserved ID.
          const contents = yield* decodeEditor({
            appConfig: notebook.metadata.app_config ?? {},
            cells: cells.map((cell) => ({
              ...cell.metadata,
              id: cell === setup ? setupId : undefined,
              code: cell.document.getText(),
            })),
          });
          return { ...contents, saved };
        }

        let source: string;
        if (textBuffer) {
          source = textBuffer.getText();
        } else {
          if (listing.path === null) {
            return yield* new Problems.NotFoundProblem({
              detail: "The untitled notebook has closed.",
            });
          }
          const uri = yield* Effect.fromResult(code.utils.parseUri(listing.id));
          source = decoder.decode(yield* workspace.fs.readFile(uri));
        }
        const saved = !textBuffer?.isDirty && !textBuffer?.isUntitled;
        const data = yield* tools.decode(source);
        const cells: Array<Notebook.Contents["cells"][number]> = [
          ...data.cells,
        ];
        if (data.setup) {
          cells.unshift({
            id: setupId,
            name: "setup",
            code: data.setup.code,
            config: { hide_code: data.setup.hide_code ?? false },
          });
        }
        return { cells, saved, appConfig: data.app_config };
      },
      Effect.mapError((error) => {
        switch (error._tag) {
          case "ConflictProblem":
          case "NotFoundProblem":
            return error;
          case "Workspace.FileSystemError":
            return new Problems.NotFoundProblem({
              detail: "Cannot read the notebook file.",
            });
          default:
            return new Problems.InternalProblem({ detail: error.message });
        }
      }),
    );

    return Notebook.Storage.of({
      load,
      save: () =>
        Effect.fail(
          new Problems.ForbiddenProblem({
            detail: "Save the notebook in VS Code.",
          }),
        ),
    });
  }),
);

const operations = ["notebook.edit"] as const;
const layerClients = Notebook.layer.pipe(
  Layer.provide(layerStorage),
  Layer.provideMerge(Catalog.layer),
  Layer.provide([
    Layer.succeed(Catalog.Operations, operations),
    SqliteClient.layer({ filename: ":memory:" }),
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
  ]),
);

type NotebookId = typeof Schemas.NotebookId.Type;
type Document = typeof Schemas.Document.Type;

/** Registers known notebooks and remembers the last revision each editor synchronized. */
export interface Interface {
  /** Lists a known marimo notebook without opening it. Its URI is its ID in this window. */
  readonly registerNotebook: (uri: vscode.Uri) => Effect.Effect<NotebookId>;
  /** Returns the revision to compare against when reopening a document. */
  readonly getLastSyncedDocument: (
    id: NotebookId,
  ) => Effect.Effect<Option.Option<Document>>;
  /** Records that the editor's cells and their order agree with this host revision. */
  readonly markSynced: (document: Document) => Effect.Effect<void>;
}

/** Keeps URI mapping and editor synchronization history local to VS Code. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/binding/Host",
) {}

const layerListings = Layer.effect(
  Service,
  Effect.gen(function* () {
    const catalog = yield* Catalog.Client;
    const project = yield* catalog.Events({ kinds: ["project"] }).pipe(
      Stream.filter((event) => event.event === "project"),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.orDie,
    );
    const registerNotebook = Effect.fn("Host.registerNotebook")(function* (
      uri: vscode.Uri,
    ) {
      const id = Schemas.NotebookId.make(uri.toString());
      const name = NodePath.posix.basename(uri.path) || "Untitled";
      yield* catalog
        .PutNotebook({
          notebook: {
            id,
            name,
            path: uri.scheme === "untitled" ? null : uri.path,
            project_id: project.data.project.id,
            modified_at: null,
            operations,
          },
        })
        .pipe(Effect.orDie);
      return id;
    });
    const lastSynced = new Map<NotebookId, Document>();
    const getLastSyncedDocument = Effect.fn("Host.getLastSyncedDocument")(
      (id: NotebookId) =>
        Effect.sync(() => Option.fromUndefinedOr(lastSynced.get(id))),
    );
    const markSynced = Effect.fn("Host.markSynced")((document: Document) =>
      Effect.sync(() => {
        lastSynced.set(document.notebook_id, document);
      }),
    );
    return Service.of({ registerNotebook, getLastSyncedDocument, markSynced });
  }),
);

/** Provides the window's catalog and notebook clients without a kernel backend. */
export const layer = layerListings.pipe(Layer.provideMerge(layerClients));

/** Adds shared execution sessions for the lifetime of the extension activation. */
export const layerWithSessions = Session.layer.pipe(Layer.provideMerge(layer));
