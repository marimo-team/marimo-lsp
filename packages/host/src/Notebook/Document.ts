/**
 * Applies edits to a notebook's cells and their display order.
 * @module
 *
 * The document record holds the cell IDs in display order. Each cell has
 * its own record, so replacing one cell leaves the others untouched.
 *
 * Use `make` for a new document or `fromRecords` to read a stored revision.
 * `apply` computes the next revision and the records changed by the edit.
 */
import { Problems, Schemas } from "@marimo-team/host-protocol";
import { Data, Effect, HashMap, Option } from "effect";
import { Digest } from "effect/crypto";

import * as Json from "./Json.ts";

type Cell = typeof Schemas.Cell.Type;
type CellId = typeof Schemas.CellId.Type;
type CellInput = typeof Schemas.CellInput.Type;
type Change = typeof Schemas.Change.Type;
type DocumentRecord = typeof Schemas.Document.Type;
type NotebookId = typeof Schemas.NotebookId.Type;

/** An immutable notebook revision with one cell for every ID in `record.order`. */
export interface Document {
  /** The display order, app configuration and version of the document. */
  readonly record: DocumentRecord;
  /** The cells indexed by ID. Use `record.order` to display them. */
  readonly cells: HashMap.HashMap<CellId, Cell>;
}

/** One record to store or remove when the notebook commits an edit. */
export type Write = Data.TaggedEnum<{
  Cell: { readonly cell: Cell };
  CellRemoved: { readonly id: CellId };
  Document: { readonly record: DocumentRecord };
}>;

/** Use `Write.$match` to handle each kind of write in an edit. */
export const Write = Data.taggedEnum<Write>();

/** The result of applying a complete edit to one revision. */
export interface Applied {
  /** The resulting revision, or the original revision if the changes cancel out. */
  readonly document: Document;
  /**
   * Persist these writes in one transaction, in the order given.
   *
   * Changed cells follow the new display order. Removals follow the previous
   * order. The document record comes last. An unchanged revision has no writes.
   */
  readonly writes: ReadonlyArray<Write>;
  /**
   * The cell results returned to the caller of `Edit`.
   *
   * Each created or replaced cell appears once, with its final version,
   * etag and fingerprint. A deleted cell maps to `null`. Reordering cells
   * alone leaves this map empty.
   */
  readonly cells: typeof Schemas.EditResponse.Type.cells;
}

const encoder = new TextEncoder();

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, encoder.encode(text));
});

const etag = (text: string) =>
  Effect.map(sha256(text), (hex) => Schemas.Etag.make(hex.slice(0, 16)));

const computeOrderEtag = (order: ReadonlyArray<CellId>) => etag(JSON.stringify(order));

const computeDocumentEtag = (order: string, appConfig: string, cells: ReadonlyArray<string>) =>
  etag([order, appConfig, ...cells].join("\n"));

// The fingerprint covers only normalized source. The etag also includes
// the name and configuration, in the field order used by marimo.
const makeCell = Effect.fnUntraced(function* (
  notebookId: NotebookId,
  input: CellInput,
  version: number,
) {
  const code = input.code.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const name = input.name ?? "_";
  const config = {
    column: input.config?.column ?? null,
    disabled: input.config?.disabled ?? false,
    hide_code: input.config?.hide_code ?? false,
    expand_output: input.config?.expand_output ?? false,
  };
  const sourceHash = yield* sha256(code);
  const parts = [
    sourceHash.slice(0, 16),
    name,
    ...Object.values(config).map((value) => JSON.stringify(value)),
  ];
  const cell: Cell = {
    id: input.id,
    notebook_id: notebookId,
    code,
    name,
    config,
    etag: yield* etag(parts.join("\n")),
    code_fingerprint: Schemas.CodeFingerprint.make(`source-sha256:${sourceHash}`),
    version,
  };
  return cell;
});

/**
 * Reconstructs a revision from a stored document record and its cells.
 *
 * Read the document and its cells in one transaction. Supply exactly one
 * cell for each ID in `record.order`. The cells can arrive in any order.
 */
export const fromRecords = (record: DocumentRecord, cells: Iterable<Cell>): Document => ({
  record,
  cells: HashMap.fromIterable(Array.from(cells, (cell) => [cell.id, cell])),
});

/** Checks the requested cells and returns the entire document in display order. */
export const cellsForRun = Effect.fn("Document.cellsForRun")(function* (
  document: Document,
  requested: (typeof Schemas.RunRequest.Type)["cells"],
) {
  for (const [index, target] of requested.entries()) {
    const cell = Option.getOrNull(HashMap.get(document.cells, target.id));
    if (cell === null || (target.etag !== undefined && cell.etag !== target.etag)) {
      return yield* new Problems.PreconditionFailedProblem({
        detail: `Cell ${target.id} is missing or has changed since it was read.`,
        index,
        cell,
        document: document.record,
      });
    }
  }

  return document.record.order.map((id) => HashMap.getUnsafe(document.cells, id));
});

/**
 * Creates an unsaved document at version 1, using the input order as its display order.
 *
 * Omit `cells` for an empty document. Duplicate cell IDs fail with
 * `InvalidRequestProblem`.
 */
export const make = Effect.fn("Document.make")(function* (
  notebookId: NotebookId,
  cells: ReadonlyArray<CellInput> = [],
  appConfig: DocumentRecord["app_config"] = {},
) {
  const order = cells.map((cell) => cell.id);
  if (new Set(order).size !== cells.length) {
    return yield* new Problems.InvalidRequestProblem({
      detail: "Two cells share an id.",
    });
  }
  const initialCells = yield* Effect.forEach(cells, (cell) => makeCell(notebookId, cell, 1));
  const orderEtag = yield* computeOrderEtag(order);
  const appConfigEtag = yield* etag(JSON.stringify(appConfig, Json.sortKeys));
  const documentEtag = yield* computeDocumentEtag(
    orderEtag,
    appConfigEtag,
    initialCells.map((cell) => cell.etag),
  );
  return fromRecords(
    {
      notebook_id: notebookId,
      order,
      app_config: appConfig,
      etag: documentEtag,
      saved_etag: null,
      order_etag: orderEtag,
      app_config_etag: appConfigEtag,
      version: 1,
    },
    initialCells,
  );
});

/**
 * Applies an edit without modifying the input document.
 *
 * Changes run in order. A change can refer to a cell created earlier in
 * the same edit. Each etag is checked against the starting revision, even
 * when an earlier change has already replaced the cell.
 *
 * An unmet precondition fails with `PreconditionFailedProblem` and the
 * zero-based index of the change. A new order must list each cell present
 * at that step exactly once, or the edit fails with `InvalidRequestProblem`.
 */
export const apply = Effect.fn("Document.apply")(function* (
  document: Document,
  changes: ReadonlyArray<Change>,
): Effect.fn.Return<
  Applied,
  Problems.PreconditionFailedProblem | Problems.InvalidRequestProblem,
  Digest.Digest
> {
  const base = document.record;
  const version = base.version + 1;
  let nextCells = document.cells;
  let order = [...base.order];
  const editedIds = new Set<CellId>();
  const preconditionFailed = (index: number, cell: Cell | null, detail: string) =>
    new Problems.PreconditionFailedProblem({
      index,
      cell,
      document: base,
      detail,
    });

  for (let index = 0; index < changes.length; index++) {
    const change = changes[index];
    switch (change.kind) {
      case "create_cell": {
        const id = change.cell.id;
        const previous = Option.getOrNull(HashMap.get(document.cells, id));
        // Deleting a cell earlier in this edit does not free its original ID.
        if (previous !== null || HashMap.has(nextCells, id)) {
          return yield* preconditionFailed(index, previous, `Cell ${id} already exists.`);
        }
        const cell = yield* makeCell(base.notebook_id, change.cell, version);
        nextCells = HashMap.set(nextCells, id, cell);
        order.push(id);
        editedIds.add(id);
        break;
      }
      case "delete_cell":
      case "replace_cell": {
        const id = change.kind === "delete_cell" ? change.id : change.cell.id;
        const previous = Option.getOrNull(HashMap.get(document.cells, id));
        if (
          !HashMap.has(nextCells, id) ||
          (change.base_etag !== "*" && previous?.etag !== change.base_etag)
        ) {
          return yield* preconditionFailed(
            index,
            previous,
            `Cell ${id} has changed since it was read.`,
          );
        }
        editedIds.add(id);
        if (change.kind === "delete_cell") {
          nextCells = HashMap.remove(nextCells, id);
          order = order.filter((other) => other !== id);
          break;
        }
        const replacement = yield* makeCell(base.notebook_id, change.cell, version);
        // Restoring the original content also restores its version.
        const unchanged =
          previous?.etag === replacement.etag &&
          previous.code === replacement.code &&
          previous.name === replacement.name;
        nextCells = HashMap.set(nextCells, id, unchanged ? previous : replacement);
        break;
      }
      case "set_order": {
        if (change.base_etag !== "*" && change.base_etag !== base.order_etag) {
          return yield* preconditionFailed(
            index,
            null,
            "The cell order has changed since it was read.",
          );
        }
        const listed = new Set(change.order);
        if (
          listed.size !== change.order.length ||
          listed.size !== order.length ||
          order.some((id) => !listed.has(id))
        ) {
          return yield* new Problems.InvalidRequestProblem({
            detail: `Change ${index} must name every cell exactly once.`,
          });
        }
        order = [...change.order];
        break;
      }
    }
  }

  const cells = Object.fromEntries(
    Array.from(editedIds, (id) => [
      id,
      Option.match(HashMap.get(nextCells, id), {
        onNone: () => null,
        onSome: (cell) => ({
          etag: cell.etag,
          code_fingerprint: cell.code_fingerprint,
          version: cell.version,
        }),
      }),
    ]),
  );

  // A missing cell means storage returned an inconsistent revision.
  const orderedCells = order.map((id) => HashMap.getUnsafe(nextCells, id));
  // Only a cell this edit wrote carries the new version.
  const changedCells = orderedCells.filter((cell) => cell.version === version);
  const reordered =
    order.length !== base.order.length || order.some((id, position) => id !== base.order[position]);
  if (!reordered && changedCells.length === 0) {
    return { document, writes: [], cells };
  }

  const removedIds = base.order.filter((id) => !HashMap.has(nextCells, id));
  const orderEtag = reordered ? yield* computeOrderEtag(order) : base.order_etag;
  const documentEtag = yield* computeDocumentEtag(
    orderEtag,
    base.app_config_etag,
    orderedCells.map((cell) => cell.etag),
  );
  const record = {
    ...base,
    order,
    etag: documentEtag,
    order_etag: orderEtag,
    version,
  };
  return {
    document: { record, cells: nextCells },
    writes: [
      ...changedCells.map((cell) => Write.Cell({ cell })),
      ...removedIds.map((id) => Write.CellRemoved({ id })),
      Write.Document({ record }),
    ],
    cells,
  };
});
