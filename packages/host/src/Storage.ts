/**
 * Connects the host to the application's notebook storage.
 * @module
 *
 * Provide this service to `Host.layer` when a file or another store supplies
 * the initial contents or needs a copy of explicitly saved revisions.
 */
import type * as Experimental from "@marimo-team/host-protocol/experimental";
import type * as Problems from "@marimo-team/host-protocol/Problems";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, type Effect } from "effect";

/** Describes the initial document and any results to restore when it opens. */
export interface Contents {
  /** Cells in display order. Keep their IDs stable so results stay attached. */
  readonly cells: ReadonlyArray<typeof Schemas.CellInput.Type>;
  readonly appConfig?: typeof Schemas.Document.Type.app_config;
  /** Set to false for a draft so `saved_etag` stays null until the first save. */
  readonly saved: boolean;
  readonly executions?: ReadonlyArray<typeof Schemas.Execution.Type>;
  readonly outputs?: ReadonlyArray<typeof Schemas.Output.Type>;
  readonly console?: ReadonlyArray<typeof Schemas.Console.Type>;
}

interface Interface {
  /**
   * Reads a listed notebook the first time the host needs its contents.
   *
   * The listing supplies the project ID and path, if any. Once the host
   * commits the initial revision, subsequent requests read from SQLite.
   * If the load fails, the next request can try again.
   */
  readonly loadNotebook: (
    notebook: typeof Schemas.Notebook.Type,
  ) => Effect.Effect<Contents, Problems.NotFoundProblem | Problems.InternalProblem>;

  /**
   * Writes the notebook's current snapshot before the host marks it saved.
   *
   * The snapshot includes the notebook, document, cells and retained results,
   * ending with a `ready` event. Use the document's `order` field to arrange
   * cells and its `etag` to identify the revision.
   *
   * The external write can succeed even if the SQLite commit fails. Use
   * `request.key` to recognize retries. If a file has changed, fail with
   * `DecisionRequiredProblem` and check `request.decisions` on the next save.
   */
  readonly saveNotebook: (
    notebook: typeof Schemas.Notebook.Type,
    snapshot: ReadonlyArray<Experimental.Notebook.StreamEvent>,
    request: {
      readonly key: string;
      readonly decisions: typeof Schemas.SaveRequest.Type.decisions;
    },
  ) => Effect.Effect<
    void,
    Problems.NotFoundProblem | Problems.InternalProblem | Problems.DecisionRequiredProblem
  >;
}

/**
 * Loads notebook contents on first use and writes snapshots on explicit saves.
 *
 * Provide both methods with `Layer.succeed(Host.Storage, { loadNotebook, saveNotebook })`.
 * Both methods run inside a host transaction. Avoid calling back into the host
 * while it waits for storage. Deleting a notebook leaves external storage intact.
 */
export class Storage extends Context.Service<Storage, Interface>()("@marimo/host/Storage") {}
