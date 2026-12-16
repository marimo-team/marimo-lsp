/**
 * Loads and saves notebooks in an external store.
 * @module
 *
 * Without this service, `notebook.save` marks the revision as saved
 * in the host's database.
 */
import type * as Experimental from "@marimo-team/host-protocol/experimental";
import type * as Problems from "@marimo-team/host-protocol/Problems";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, type Effect } from "effect";

type NotebookId = typeof Schemas.NotebookId.Type;
type StreamEvent = typeof Experimental.Notebook.StreamEvent.Type;
type CellInput = typeof Schemas.CellInput.Type;

/** Supplies the initial revision and any results retained by the store. */
export interface Contents {
  /**
   * Lists cells in display order. The host assigns each missing ID on load.
   *
   * Preserve reserved IDs such as `setup` and IDs referenced by retained
   * executions. After loading, clients choose IDs when creating cells with `Edit`.
   */
  readonly cells: ReadonlyArray<Omit<CellInput, "id"> & { readonly id?: CellInput["id"] }>;
  readonly appConfig?: typeof Schemas.Document.Type.app_config;
  /** Set to true when the loaded revision matches the saved file. A draft starts with a null `saved_etag`. */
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
   * Return `ConflictProblem` if the store cannot choose between competing
   * drafts. A failed load leaves no partial revision, so a later request can retry.
   */
  readonly load: (
    listing: typeof Schemas.Notebook.Type,
  ) => Effect.Effect<
    Contents,
    Problems.NotFoundProblem | Problems.ConflictProblem | Problems.InternalProblem
  >;

  /**
   * Writes the notebook's current snapshot before the host marks it saved.
   *
   * The array contains the same events as an unfiltered `Notebook.Client.Events`
   * snapshot through `ready`, inclusive. The document's `order` determines
   * cell order. Its `etag` identifies the revision being saved.
   *
   * The request key identifies retries. If the file has changed, the store
   * can request a decision before overwriting it. If another client owns saves,
   * omit `notebook.save` from the listing and return `ForbiddenProblem`.
   */
  readonly save: (
    id: NotebookId,
    snapshot: ReadonlyArray<StreamEvent>,
    request: {
      readonly key: string;
      readonly decisions: typeof Schemas.SaveRequest.Type.decisions;
    },
  ) => Effect.Effect<
    void,
    | Problems.NotFoundProblem
    | Problems.InternalProblem
    | Problems.DecisionRequiredProblem
    | Problems.ForbiddenProblem
  >;
}

/** Loads listed notebooks on first access and writes snapshots on `notebook.save`. */
export class Storage extends Context.Service<Storage, Interface>()(
  "@marimo/host/Notebook/Storage",
) {}
