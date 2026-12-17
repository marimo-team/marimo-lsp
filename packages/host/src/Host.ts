/**
 * Lets the embedding application manage which projects and notebooks the host advertises.
 * @module
 */
import type * as Problems from "@marimo-team/host-protocol/Problems";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, type Effect } from "effect";

export interface Interface {
  /** Publishes a project and subsequent changes to its metadata. */
  readonly registerProject: (project: typeof Schemas.Project.Type) => Effect.Effect<void>;
  /** Removes the project and its listings, leaving notebook data intact. */
  readonly unregisterProject: (id: typeof Schemas.ProjectId.Type) => Effect.Effect<void>;
  /** Lists a notebook without reading its contents. A request ID correlates client writes. */
  readonly registerNotebook: (
    notebook: typeof Schemas.Notebook.Type,
    request?: string,
  ) => Effect.Effect<void, Problems.NotFoundProblem | Problems.ConflictProblem>;
  /** Removes only the listing. Clients already using the notebook can keep working. */
  readonly unregisterNotebook: (
    id: typeof Schemas.NotebookId.Type,
    request?: string,
  ) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()("@marimo/host/Host") {}
