/**
 * Manages the projects and notebooks a host advertises to clients.
 * @module
 */
import type * as Problems from "@marimo-team/host-protocol/Problems";
import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Context, type Effect } from "effect";

/**
 * Publishes listings as the application discovers, renames or removes notebooks.
 *
 * Repeating an unchanged registration emits no events. If a client request
 * prompted a change, pass its key as `requestId` to identify the resulting events.
 */
export interface Interface {
  /** Adds a project or updates its metadata under the same ID. */
  readonly registerProject: (project: typeof Schemas.Project.Type) => Effect.Effect<void>;

  /** Withdraws the project and its listings without closing notebooks or stopping runtimes. */
  readonly unregisterProject: (id: typeof Schemas.ProjectId.Type) => Effect.Effect<void>;

  /**
   * Lists a notebook without reading its contents.
   *
   * Register the project first. Once loaded, a notebook keeps its edits when
   * you update its name, path or permissions. Moving an existing ID to another
   * project or reusing a deleted ID fails with `ConflictProblem`. Use a new
   * ID to register a replacement.
   *
   * The notebook's `operations` list controls what clients may request.
   * Grant `runtime.start`, `runtime.stop` and `runtime.restart` to let clients
   * manage its runtime. Changing permissions does not stop a running kernel.
   */
  readonly registerNotebook: (
    notebook: typeof Schemas.Notebook.Type,
    requestId?: string,
  ) => Effect.Effect<void, Problems.NotFoundProblem | Problems.ConflictProblem>;

  /**
   * Removes a listing while preserving the notebook and any external file.
   *
   * Clients can still access a loaded notebook by ID. Its runtime keeps
   * running. Register the notebook again to restore both listings and
   * allow clients to rename it.
   */
  readonly unregisterNotebook: (
    id: typeof Schemas.NotebookId.Type,
    requestId?: string,
  ) => Effect.Effect<void>;
}

/** Provides the application's registration methods through `yield* Host.Service`. */
export class Service extends Context.Service<Service, Interface>()("@marimo/host/Host") {}
