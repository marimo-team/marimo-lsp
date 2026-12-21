/**
 * Defines the requests, replies and errors of the notebook protocol.
 * @module
 */
import * as Protocol from "@marimo-team/host-protocol";
import { Problems, Schemas } from "@marimo-team/host-protocol";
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
   * Creates an empty notebook in a project without a filesystem root.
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
      Problems.UnsupportedOperationProblem,
    ]),
  }),
  // notebook.update
  /**
   * Renames the notebook without changing the document version.
   *
   * The notebook must still be listed. The host publishes the new name
   * to the catalog after the rename commits.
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
   * Deletes a notebook.
   *
   * If the notebook has a runtime, its state must be `ended`.
   *
   * The notebook's cursors expire and open streams end after their queues drain.
   * Deleting an unopened notebook skips loading and leaves any external file intact.
   */
  Rpc.make("Delete", {
    payload: { id: Schemas.NotebookId, key: Schema.String },
    primaryKey: (payload) => payload.key,
    error: Schema.Union([...Problems.Common.members, Problems.ConflictProblem]),
  }),
  // notebook.edit
  /**
   * Applies an ordered batch of changes as one edit.
   *
   * Each change sees preceding changes in the batch. The host checks etags
   * against the starting revision. A stale etag rejects the whole edit and
   * `PreconditionFailedProblem.index` identifies the first failing change.
   *
   * The reply pairs the resulting document with the final version, etag
   * and fingerprint of each edited cell. Deleted cells map to `null`.
   */
  Rpc.make("Edit", {
    payload: {
      id: Schemas.NotebookId,
      changes: Schemas.EditRequest.fields.changes,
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

  /** Reuses a live runtime or starts a new one. */
  Rpc.make("Start", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      decisions: Schemas.StartRuntimeRequest.fields.decisions,
    },
    primaryKey: (payload) => payload.key,
    success: Schema.Struct({ runtime: Schemas.Runtime, started: Schema.Boolean }),
    error: Problems.Common,
  }),

  /** Requests shutdown and cancels any pending replacement. */
  Rpc.make("Stop", {
    payload: { id: Schemas.NotebookId, key: Schema.String },
    primaryKey: (payload) => payload.key,
    success: Schemas.Runtime,
    error: Schema.Union([...Problems.Common.members, Problems.NoRuntimeProblem]),
  }),

  /** Reserves a new ID and starts the replacement once the current runtime ends. */
  Rpc.make("Restart", {
    payload: { id: Schemas.NotebookId, key: Schema.String },
    primaryKey: (payload) => payload.key,
    success: Schemas.Runtime,
    error: Schema.Union([
      ...Problems.Common.members,
      Problems.NoRuntimeProblem,
      Problems.ConflictProblem,
    ]),
  }),

  /**
   * Queues the requested cells against the current document revision.
   *
   * A missing cell or stale etag rejects the whole request. A retry returns
   * the latest state of the same run.
   */
  Rpc.make("Run", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      cells: Schemas.RunRequest.fields.cells,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Run,
    error: Schema.Union([
      ...Problems.Common.members,
      Problems.NoRuntimeProblem,
      Problems.ConflictProblem,
      Problems.PreconditionFailedProblem,
    ]),
  }),

  /** Queues scratch code alongside cell runs without editing the document. */
  Rpc.make("Execute", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      code: Schemas.ExecuteRequest.fields.code,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Run,
    error: Schema.Union([
      ...Problems.Common.members,
      Problems.NoRuntimeProblem,
      Problems.ConflictProblem,
    ]),
  }),

  /** Requests cancellation of one run and returns its state at acceptance. */
  Rpc.make("Cancel", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      run: Schemas.RunId,
    },
    primaryKey: (payload) => payload.key,
    // Keep the acknowledgement separate from the run receipt updated by Once.updateRun.
    success: Schema.Struct({ run: Schemas.Run }),
    error: Schema.Union([...Problems.Common.members, Problems.ConflictProblem]),
  }),

  /** Interrupts current work and cancels queued runs. The runtime stays ready. */
  Rpc.make("Interrupt", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Runtime,
    error: Schema.Union([
      ...Problems.Common.members,
      Problems.NoRuntimeProblem,
      Problems.ConflictProblem,
    ]),
  }),

  /** Answers a pending input and returns its updated record without the submitted text. */
  Rpc.make("Reply", {
    payload: {
      id: Schemas.NotebookId,
      key: Schema.String,
      input: Schemas.ItemId,
      value: Schemas.InputReplyRequest.fields.value,
    },
    primaryKey: (payload) => payload.key,
    success: Schemas.Input,
    error: Schema.Union([...Problems.Common.members, Problems.ConflictProblem]),
  }),
)
  // Only writes have a request key. Events can resume from a cursor.
  .middleware(Once)
  .add(
    // notebook.events
    /**
     * Streams a notebook's current records and subsequent changes.
     *
     * Without a cursor the stream starts with a snapshot. A valid cursor
     * resumes with changes since that position, which may omit intermediate
     * versions of a record. A `reset` precedes a replacement snapshot when
     * the host can no longer resume. Both paths reach `ready` before live events.
     */
    Rpc.make("Events", {
      payload: {
        id: Schemas.NotebookId,
        /** The last event ID processed with the same filters. */
        cursor: Schema.optional(Schema.String),
        /** Omit for all records and removals. An empty list selects only `ready` and `reset`. */
        kinds: Schema.optional(Schema.Array(Schemas.ObjectKind)),
        /** Restricts the stream to records belonging to this run. */
        run: Schema.optional(Schemas.RunId),
        /** The local host currently ignores attachment identity. */
        identity: Schema.optional(Schema.String),
      },
      success: Protocol.Notebook.StreamEvent,
      error: Problems.Common,
      stream: true,
    }),
  );
