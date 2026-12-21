/**
 * Hosts marimo notebooks and publishes changes to their contents and runtimes.
 * @module
 *
 * Use `Host.Service` to register each project before its notebooks. Reuse IDs
 * across scans, even after a rename. Clients see listings immediately. If you
 * provide `Host.Storage`, the host loads notebook contents on first use.
 *
 * A runtime holds the state of one notebook's kernel. The host tracks its
 * status and publishes changes on the notebook and catalog streams. Your
 * application supplies the runtime backend when it builds `Host.layer`.
 *
 * Use `Host.serveLocal` to let clients on this machine discover the host.
 * Use `Host.routes` to mount the same API in an existing HTTP application
 * with its own authentication.
 *
 * @example
 * Register an editable notebook in an in-memory host without compute.
 *
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import * as Host from "@marimo-team/host";
 * import * as Schemas from "@marimo-team/host-protocol/Schemas";
 * import { Effect, Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 *
 * const hostLayer = Layer.provide(Host.layer, [
 *   Host.Runtimes.layerUnavailable,
 *   SqliteClient.layer({ filename: ":memory:" }),
 *   Digest.layerWebCrypto,
 *   SecureRandom.layerWebCrypto,
 * ]);
 *
 * const register = Effect.gen(function* () {
 *   const host = yield* Host.Service;
 *   const projectId = Schemas.ProjectId.make("reports");
 *   yield* host.registerProject({
 *     id: projectId,
 *     name: "Reports",
 *     root: null,
 *     status: "indexed",
 *     message: null,
 *     operations: [],
 *   });
 *   yield* host.registerNotebook({
 *     id: Schemas.NotebookId.make("sales"),
 *     project_id: projectId,
 *     name: "Sales",
 *     path: null,
 *     modified_at: null,
 *     operations: ["notebook.edit", "notebook.save"],
 *   });
 * });
 *
 * const reportsLayer = Layer.provideMerge(Layer.effectDiscard(register), hostLayer);
 * ```
 */
import { Layer } from "effect";

import * as Catalog from "./Catalog.ts";
import * as Notebook from "./Notebook.ts";

export { type Interface, Service } from "./Host.ts";
export * as Runtimes from "./Runtimes.ts";
export { type Contents, Storage } from "./Storage.ts";

/**
 * Provides the catalog, notebooks and registration service for one host.
 *
 * Share this layer between registration and HTTP requests. Supply a SQLite
 * client, `Digest`, `SecureRandom` and a runtime backend from `Host.Runtimes`.
 * Use `Host.Runtimes.layerUnavailable` to serve notebooks without compute.
 *
 * A database without projects starts with a project named `Notebooks`.
 * A file-backed database preserves edits and runtime IDs across host restarts.
 * The host reconnects to active runtimes by ID. The backend owns kernel memory.
 *
 * Without `Host.Storage`, newly registered notebooks start empty and a save
 * marks the current revision as saved in SQLite.
 */
export const layer = Layer.provideMerge(Notebook.layer, Catalog.layer);

export { routes } from "./Http.ts";
export { serveLocal } from "./Local.ts";
