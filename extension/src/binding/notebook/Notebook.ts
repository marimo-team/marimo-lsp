/**
 * Links an open VS Code document to the host's accepted notebook revision.
 * @module
 *
 * The editor can have an unsynchronized draft. Cell objects identify moves
 * within that draft. On reopen or reload, matching by source recovers the
 * host IDs even though VS Code has replaced the cell objects.
 */
import { Kernel, Notebook, Session } from "@marimo-team/host";
import * as S from "@marimo-team/host-protocol/Schemas";
import {
  Deferred,
  Effect,
  Equal,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import { SecureRandom } from "effect/crypto";
import type * as vscode from "vscode";

import { LanguageId } from "../../constants.ts";
import { planCellEdit } from "../../host/notebook/planCellEdit.ts";
import * as VsCode from "../../platform/VsCode.ts";
import type * as Workspace from "../../platform/Workspace.ts";
import type * as Environments from "../../python/Environments.ts";
import * as Host from "./Host.ts";
import { matchCells } from "./matchCells.ts";

type CellId = typeof S.CellId.Type;
export type Widgets = Session.Widgets;

const decodeCells = Schema.decodeUnknownEffect(Schema.Array(S.CellInput));
const Metadata = Schema.Record(Schema.String, Schema.Unknown);
const CellSnapshot = Schema.Struct({
  id: S.CellId,
  /** The live VS Code cell. Read `code` for the text captured in this snapshot. */
  cell: VsCode.Schema.NotebookCell,
  code: Schema.String,
  metadata: Metadata,
  /** The text document version when the source was read. */
  version: Schema.Number,
});
type CellSnapshot = typeof CellSnapshot.Type;

/** Combines the current editor draft with results from the shared session. */
export interface Model extends Session.State {
  readonly id: typeof S.NotebookId.Type;
  /** Editor order and source text, which can differ from the accepted revision. */
  readonly cells: readonly CellSnapshot[];
  readonly metadata: typeof Metadata.Type;
}

/** Reads the cells in editor order and reuses each unchanged cell's snapshot. */
function readCells(
  document: vscode.NotebookDocument,
  pendingCellIds: Set<CellId>,
  previous: readonly CellSnapshot[],
  reload?: number,
  initial?: Notebook.Revision,
) {
  const sources = new Map(previous.map((source) => [source.cell, source]));
  const cells = document.getCells();
  const setup = cells.find((cell) => cell.metadata.isSetup);
  const reloaded = new Map<vscode.NotebookCell, CellId>();
  if (initial || reload !== undefined) {
    // A file reload replaces editor cells. Match their source before assigning IDs.
    const handles = new Set(cells);
    const before = initial
      ? initial.cells.filter(({ id }) => id !== "setup")
      : previous.filter(({ cell, id }) => !handles.has(cell) && id !== "setup");
    const after = cells.filter(
      (cell) =>
        cell !== setup &&
        !sources.has(cell) &&
        (initial || cell.metadata.marimoLoadId === reload),
    );
    const matches = matchCells(
      before.map(({ code }) => code),
      after.map((cell) => cell.document.getText()),
    );
    matches.forEach((old, i) => {
      if (old !== undefined) reloaded.set(after[i], before[old].id);
    });
  }

  return cells.map((cell) => {
    let source = sources.get(cell);
    // Pasting a setup block can change which cell owns the reserved ID.
    if (source && (source.id === "setup") !== (cell === setup)) {
      source = undefined;
    }
    if (
      source &&
      source.version === cell.document.version &&
      source.metadata === cell.metadata
    ) {
      return source;
    }

    // Pasted metadata can contain an existing ID. Trust it only while
    // inserting cells that the host already accepted. Choose a fresh ID
    // here for new editor cells so later moves can reuse it before the edit commits.
    let id = source?.id ?? reloaded.get(cell);
    if (id === undefined) {
      if (cell === setup) id = S.CellId.make("setup");
      else if (pendingCellIds.delete(cell.metadata.id))
        id = S.CellId.make(cell.metadata.id);
      else id = S.CellId.make(SecureRandom.uuidV4Unsafe());
    }
    return {
      id,
      cell: Equal.byReferenceUnsafe(cell),
      code: cell.document.getText(),
      metadata: cell.metadata,
      version: cell.document.version,
    };
  });
}

/** Selects the Python executable and controller to use when starting or reusing a kernel. */
export interface RunTarget {
  /** Python command used to launch the kernel. */
  readonly python: Environments.Command;
  /** Identifies the VS Code controller that displays the results. Omit for runs without a controller. */
  readonly controllerId?: string;
}

/** A host run paired with the exact editor sources submitted for it. */
export interface Run extends Session.Run {
  readonly sources: Model["cells"];
}

/**
 * Submits work to the same Python process throughout a `withRuntime` callback.
 *
 * Both operations sync unsaved edits and return when the host accepts the run.
 * Subscribe to `run.changes` to follow the run and inspect its executions.
 */
export interface Runtime {
  /** Submits code without adding a cell or displaying its output in the notebook. */
  readonly execute: (code: string) => Effect.Effect<Run, Kernel.Error>;
  /** Submits the selected cells, optionally checking a precondition just before submission. */
  readonly run: (
    cells: readonly vscode.NotebookCell[],
    isCurrent?: () => boolean,
  ) => Effect.Effect<Run, Kernel.Error>;
}

/**
 * Attaches a document to its host session for the caller's scope.
 *
 * Both cell and scratch runs flush pending edits first. On reopen, VS Code
 * can submit changes from disk against its last synchronized revision. If a
 * different client has edited that revision, only insertions merge automatically.
 * Other differences block submission until the editor and host agree.
 *
 * Closing the scope releases editor subscriptions and leaves the kernel running.
 */
export const attach = Effect.fn("Notebook.attach")(function* (
  document: vscode.NotebookDocument,
) {
  const { workspace } = yield* VsCode.Service;
  const host = yield* Host.Service;
  const client = yield* Notebook.Client;
  const sessions = yield* Session.Service;
  const id = yield* host.registerNotebook(document.uri);
  // Each value is a complete revision, so slow readers can skip older ones.
  // If the host closes a full queue, resubscribe for a fresh snapshot.
  const revisions = yield* Notebook.revisions(client, id).pipe(
    Stream.repeat(Schedule.forever),
    Stream.share({
      capacity: 1,
      strategy: "sliding",
      replay: 1,
      idleTimeToLive: Infinity,
    }),
  );
  const readRevision = (minimumVersion = 0) =>
    revisions.pipe(
      Stream.filter((revision) => revision.document.version >= minimumVersion),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(Kernel.asError),
    );
  const initial = yield* readRevision();
  // Version 1 comes from storage. A later version can include edits from
  // other clients that this editor has never seen.
  let syncBase = Option.getOrElse(yield* host.getLastSyncedDocument(id), () =>
    initial.document.version === 1 ? initial.document : undefined,
  );
  const session = yield* sessions.get(id);
  const closed = yield* Deferred.make<void>();
  const lock = yield* Semaphore.make(1);
  const pendingCellIds = new Set<CellId>();
  let editorVersion = document.version;
  let loadId: unknown = document.metadata.marimoLoadId;
  const draft = yield* SubscriptionRef.make({
    cells: readCells(document, pendingCellIds, [], undefined, initial),
    metadata: document.metadata,
  });

  const captureDraft = Effect.gen(function* () {
    const nextLoad: unknown = document.metadata.marimoLoadId;
    const reload =
      typeof nextLoad === "number" && nextLoad !== loadId
        ? nextLoad
        : undefined;
    if (document.version === editorVersion && reload === undefined) return;
    editorVersion = document.version;
    loadId = nextLoad;
    yield* SubscriptionRef.update(draft, (previous) => ({
      cells: readCells(document, pendingCellIds, previous.cells, reload),
      metadata: document.metadata,
    }));
  });

  const insertCells = Effect.fnUntraced(function* ({
    order,
    created,
  }: Kernel.CellInsertion) {
    yield* captureDraft;
    const existing = SubscriptionRef.getUnsafe(draft).cells;
    const positions = new Map(existing.map((source, i) => [source.id, i]));
    // Walk backward so each new cell is inserted before the next cell still in the editor.
    let index = existing.length;
    const groups = new Map<number, Workspace.CodeCell[]>();
    const added = new Set<CellId>();
    for (let i = order.length - 1; i >= 0; --i) {
      const id = order[i];
      const cell = created.get(id);
      if (!cell || positions.has(id)) {
        index = positions.get(id) ?? index;
        continue;
      }
      const group = groups.get(index) ?? [];
      group.push({
        value: cell.code,
        languageId: LanguageId.Python,
        metadata: {
          id,
          isSetup: id === "setup",
          name: cell.name,
          config: cell.config,
        },
      });
      groups.set(index, group);
      added.add(id);
    }
    if (!groups.size) {
      return;
    }

    const insertions = Array.from(groups, ([index, cells]) => ({
      index,
      cells: cells.reverse(),
    }));

    // VS Code may report the inserted cells before the edit promise resolves.
    for (const id of added) {
      pendingCellIds.add(id);
    }

    yield* workspace.insertNotebookCells(document, insertions).pipe(
      Effect.flatMap((applied) =>
        applied
          ? captureDraft
          : Effect.fail(
              new Kernel.Error({
                message:
                  "VS Code could not insert the cells created by marimo.",
              }),
            ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          for (const id of added) {
            pendingCellIds.delete(id);
          }
        }),
      ),
    );
  }, Effect.mapError(Kernel.asError));

  // An insertion can arrive while the user is editing another cell. Merge
  // only when all previous IDs, their order and their contents still agree.
  const acceptInsertions = Effect.fnUntraced(function* (
    next: Notebook.Revision,
  ) {
    if (!syncBase || next.document.version <= syncBase.version) return false;
    const known = new Set(syncBase.order);
    const previous = next.cells.filter((cell) => known.has(cell.id));
    const { order, version } = syncBase;
    if (
      previous.length !== order.length ||
      previous.some((cell, i) => cell.id !== order[i] || cell.version > version)
    )
      return false;
    const created = new Map(
      next.cells
        .filter((cell) => !known.has(cell.id))
        .map((cell) => [cell.id, cell]),
    );
    if (!created.size) return false;
    yield* insertCells({ order: next.document.order, created });
    syncBase = next.document;
    return true;
  });

  const revisionConflict = new Kernel.Error({
    message:
      "The notebook has changed in another client. Reconcile the editor with the host before running.",
  });
  // A change can arrive while Edit is in flight. Keep going until the
  // accepted revision covers the latest editor version.
  const flushEdits = Effect.gen(function* () {
    for (;;) {
      yield* captureDraft;
      const sources = SubscriptionRef.getUnsafe(draft).cells;
      const dirtySource = (yield* workspace.getTextDocuments).find(
        (text) => text.uri.toString() === id && text.isDirty,
      );
      if (dirtySource) {
        return yield* new Kernel.Error({
          message: document.isDirty
            ? "The notebook and its Python source both have unsaved edits."
            : "Save or discard the unsaved Python source before running the notebook.",
        });
      }
      const cells = yield* decodeCells(
        sources.map(({ id, code, metadata }) => ({
          ...metadata,
          id,
          code: code.replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
        })),
      ).pipe(Effect.mapError(Kernel.asError));
      const next = yield* readRevision();
      if (yield* acceptInsertions(next)) continue;
      const changes = planCellEdit(
        next.cells,
        cells,
        next.document.order_etag,
        new Set(next.document.order),
      );
      if (changes.length) {
        if (next.document.etag !== syncBase?.etag)
          return yield* revisionConflict;
        const receipt = yield* client
          .Edit({
            id,
            changes,
            expectedEtag: next.document.etag,
            key: SecureRandom.uuidV4Unsafe(),
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "PreconditionFailedProblem"
                ? revisionConflict
                : Kernel.asError(error),
            ),
          );
        syncBase = receipt.document;
        // A receipt can precede its events. Never diff against an older snapshot.
        yield* readRevision(syncBase.version);
      } else {
        syncBase = next.document;
      }
      yield* host.markSynced(syncBase);
      if (editorVersion === document.version)
        return { sources, etag: syncBase.etag };
    }
  });
  const refreshFromEditor = lock.withPermit(flushEdits).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning("Could not synchronize the notebook").pipe(
        Effect.annotateLogs({ notebookId: id, reason: error.message }),
      ),
    ),
  );
  yield* refreshFromEditor;
  yield* revisions.pipe(
    Stream.runForEach((revision) =>
      Effect.suspend(() =>
        revision.document.version > (syncBase?.version ?? 0)
          ? refreshFromEditor
          : Effect.void,
      ),
    ),
    Effect.ignore({ log: true }),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
  const detached = Deferred.await(closed);
  const changes = SubscriptionRef.changes(draft).pipe(
    Stream.zipLatestWith(
      session.changes,
      ({ cells, metadata }, { runtime, results, widgets }): Model => ({
        id,
        cells,
        metadata,
        runtime,
        results,
        widgets,
      }),
    ),
    Stream.interruptWhen(detached),
  );

  const withRuntime = Effect.fn("Notebook.withRuntime")(function* <A, E, R>(
    target: RunTarget,
    use: (runtime: Runtime) => Effect.Effect<A, E, R>,
  ) {
    return yield* session
      .withRuntime(
        { ...target, notebookPath: document.uri.fsPath },
        (runtime) => {
          const submit = Effect.fn("Notebook.submit")(
            function* (
              cells: readonly vscode.NotebookCell[],
              code?: string,
              isCurrent?: () => boolean,
            ) {
              const { sources, etag } = yield* flushEdits;
              const targets: CellId[] = [];
              for (const cell of cells) {
                const source = sources[cell.index];
                if (source?.cell !== cell)
                  return yield* new Kernel.Error({
                    message: "A requested cell is no longer in this notebook.",
                  });
                targets.push(source.id);
              }
              const run = yield* runtime.submit(
                etag,
                code === undefined ? { targets } : { code },
                isCurrent,
              );
              return { ...run, sources };
            },
            (effect) => lock.withPermit(effect),
          );
          return use({
            run: (cells, current) => submit(cells, undefined, current),
            execute: (code) => submit([], code),
          });
        },
      )
      .pipe(Effect.raceFirst(detached.pipe(Effect.andThen(Effect.interrupt))));
  });

  return {
    withRuntime,
    changes,
    refreshFromEditor,
    cancel: session.cancel,
    interrupt: session.interrupt,
    restart: session.restart,
    stop: session.stop,
    widgets: (editor: vscode.NotebookEditor): Widgets => {
      const widgets = session.widgets(editor);
      return {
        ...widgets,
        subscribe: widgets.subscribe.pipe(
          Effect.map(Stream.interruptWhen(detached)),
        ),
      };
    },
  };
});
