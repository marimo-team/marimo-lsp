/**
 * Builds a marimo host that lets clients discover, edit and save notebooks.
 * @module
 *
 * The application chooses which notebooks to list. Register each project
 * before its notebooks and reuse their IDs across scans, even after a rename.
 * Clients see a listing immediately. If you provide `Host.Storage`, the host
 * calls its `loadNotebook` method when it first needs the contents.
 *
 * Use `Host.serveLocal` to let clients on this machine discover the host.
 * Use `Host.routes` to mount the same API in an existing HTTP application
 * with its own authentication.
 *
 * @example
 * Register a notebook in an in-memory host.
 *
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import * as Host from "@marimo-team/host";
 * import * as Schemas from "@marimo-team/host-protocol/Schemas";
 * import { Effect, Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 *
 * const hostLayer = Host.layer.pipe(
 *   Layer.provide([
 *     SqliteClient.layer({ filename: ":memory:" }),
 *     Digest.layerWebCrypto,
 *     SecureRandom.layerWebCrypto,
 *   ]),
 * );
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
 * const reports = Layer.effectDiscard(register).pipe(Layer.provideMerge(hostLayer));
 * ```
 */
import { Layer } from "effect";

import * as Catalog from "./Catalog.ts";
import * as Notebook from "./Notebook.ts";

export { type Interface, Service } from "./Host.ts";
export * as Runtimes from "./Runtimes.ts";
export { type Contents, Storage } from "./Storage.ts";

/**
 * Provides one catalog and its notebooks for the lifetime of the layer.
 *
 * Supply a SQLite client, `Digest` and `SecureRandom`. A database with no
 * projects starts with a project named `Notebooks`. Use a file-backed database
 * to preserve edits across restarts. Without `Host.Storage`, newly registered
 * notebooks start empty and saves only mark a revision as saved in SQLite.
 */
export const layer = Notebook.layer.pipe(Layer.provideMerge(Catalog.layer));

export { routes } from "./Http.ts";
export { serveLocal } from "./Local.ts";
