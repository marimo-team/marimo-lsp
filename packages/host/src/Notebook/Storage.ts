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

/** The cells in display order and any retained results, linked by execution ID. */
export interface Contents {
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
  readonly load: (
    listing: typeof Schemas.Notebook.Type,
  ) => Effect.Effect<Contents, Problems.NotFoundProblem | Problems.InternalProblem>;

  /**
   * Writes the notebook's current snapshot before the host marks it saved.
   *
   * The array contains the same events as an unfiltered `Notebook.Events`
   * snapshot through `ready`, inclusive. The document's `order` determines
   * cell order. Its `etag` identifies the revision being saved.
   *
   * The request key identifies retries. If the file has changed, the store
   * can request a decision before overwriting it.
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
    Problems.NotFoundProblem | Problems.InternalProblem | Problems.DecisionRequiredProblem
  >;
}

/** Loads listed notebooks on first access and writes snapshots on `notebook.save`. */
export class Storage extends Context.Service<Storage, Interface>()(
  "@marimo/host/Notebook/Storage",
) {}
