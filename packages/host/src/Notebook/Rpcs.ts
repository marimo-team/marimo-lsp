/**
 * Defines the requests, replies and errors of the notebook protocol.
 * @module
 */
import * as Experimental from "@marimo-team/host-protocol/experimental";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import { Once } from "./Once.ts";

/**
 * Defines the notebook operations in the host protocol.
 *
 * The `key` of a write corresponds to the protocol's `Idempotency-Key`.
 * {@link Once} handles retries before the request reaches its handler.
 */
export const Rpcs = RpcGroup.make(
  // notebook.create
  /**
   * Creates an empty notebook in an existing project.
   *
   * Derive `id` from the creation key with `Notebook.idOf`. Once the retry
   * window expires, reusing the ID fails with `ConflictProblem` even if the
   * original notebook was deleted.
   */
  Rpc.make("Create", {
    payload: {
      id: Schemas.NotebookId,
      project: Schemas.ProjectId,
      name: Schema.String,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Notebook,
    error: Schema.Union([
      Problems.NotFoundProblem,
      Problems.ConflictProblem,
      Problems.ForbiddenProblem,
    ]),
  }),
  // notebook.update
  /**
   * Renames the notebook without changing the document version.
   *
   * The host publishes the new name to the catalog after the rename commits.
   * Repeating the current name publishes no events.
   */
  Rpc.make("Rename", {
    payload: {
      id: Schemas.NotebookId,
      name: Schema.String,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Notebook,
    error: Problems.Common,
  }),
  // notebook.delete
  /**
   * Deletes the notebook's records and asks the catalog to remove its listing.
   *
   * The notebook's cursors expire and open streams end after their queues drain.
   * Deleting the records leaves any external file intact.
   */
  Rpc.make("Delete", {
    payload: { id: Schemas.NotebookId, key: Schema.String },
    primaryKey: (payload) => payload.key,
    error: Problems.Common,
  }),
  // notebook.edit
  /**
   * Applies an ordered batch of changes as one edit.
   *
   * Each change sees preceding changes in the batch. The host checks cell
   * and order etags against the starting revision. A stale etag rejects the
   * batch and `PreconditionFailedProblem.index` identifies the failing change.
   *
   * When replacing an entire draft, pass `expectedEtag` from the document
   * you read. This also catches edits to cells outside the batch. A mismatch
   * fails before the first change with index zero and a null cell.
   *
   * The reply pairs the resulting document with the final version, etag
   * and fingerprint of each edited cell. Deleted cells map to `null`.
   */
  Rpc.make("Edit", {
    payload: {
      id: Schemas.NotebookId,
      changes: Schemas.EditRequest.fields.changes,
      /** Rejects the edit if the current document etag differs. */
      expectedEtag: Schema.optional(Schemas.Etag),
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.EditResponse,
    error: Schema.Union([...Problems.Common.members, Problems.PreconditionFailedProblem]),
  }),
  // notebook.save
  /**
   * Marks the current document revision as saved without changing its version.
   *
   * A new notebook has a null `saved_etag` until its first save. If the host
   * provides storage, it writes the snapshot before updating `saved_etag`.
   */
  Rpc.make("Save", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      /** The host rejects the save before writing if the current etag differs. */
      expectedEtag: Schema.optional(Schemas.Etag),
      ...Schemas.SaveRequest.fields,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.EditResponse,
    error: Schema.Union([
      ...Problems.Common.members,
      Problems.PreconditionFailedProblem,
      Problems.DecisionRequiredProblem,
    ]),
  }),
)
  // Only writes have a request key. Events can resume from a cursor.
  .middleware(Once)
  .add(
    // notebook.events
    /**
     * Streams a notebook's current records and subsequent changes.
     *
     * Opening the stream can trigger the first load. If storage finds
     * competing drafts, resolve the `ConflictProblem` and subscribe again.
     *
     * Without a cursor the stream starts with a snapshot. A valid cursor
     * resumes with changes since that position, which may omit intermediate
     * versions of a record. A `reset` precedes a replacement snapshot when
     * the host can no longer resume. Both paths reach `ready` before live events.
     *
     * A session publishes runs, executions, output and console entries here.
     * Use the `run` filter to follow a submission by receipt. For complete
     * revisions in display order, use `Notebook.revisions`.
     */
    Rpc.make("Events", {
      payload: {
        id: Schemas.NotebookId,
        /** The last event ID processed with the same filters. */
        cursor: Schema.optional(Schema.String),
        /** Omit for all records and removals. An empty list selects only `ready` and `reset`. */
        kinds: Schema.optional(Schema.Array(Experimental.Schemas.ObjectKind)),
        /** Restricts the stream to records belonging to this run. */
        run: Schema.optional(Schemas.RunId),
        /** The local host currently ignores attachment identity. */
        identity: Schema.optional(Schema.String),
      },
      success: Experimental.Notebook.StreamEvent,
      error: Schema.Union([...Problems.Common.members, Problems.ConflictProblem]),
      stream: true,
    }),
  );
