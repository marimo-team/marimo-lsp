/**
 * Shares notebook revisions and execution results across clients in one process.
 * @module
 *
 * Use `Catalog.Client` to find a notebook and `Notebook.revisions` to read it.
 * An editor can keep a local draft. Other clients see its changes only after
 * `Notebook.Client.Edit` accepts them.
 *
 * A host can register a file with `Catalog.Client.PutNotebook` before reading it.
 * Provide `Notebook.Storage` to load the file on first access and write snapshots
 * on save. Later reads use SQLite, including when an editor reopens the file.
 *
 * For execution, provide a `Kernel.Service` backend to `Session.layer`.
 * Closing an editor leaves its session available to other clients. Stopping
 * the kernel preserves the notebook. Closing the host releases all sessions.
 *
 * @example
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import { Catalog, Kernel, Notebook, Session } from "@marimo-team/host";
 * import { Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 *
 * const host = Notebook.layer.pipe(
 *   Layer.provideMerge(Catalog.layer),
 *   Layer.provide([
 *     SqliteClient.layer({ filename: ":memory:" }),
 *     Digest.layerWebCrypto,
 *     SecureRandom.layerWebCrypto,
 *   ]),
 * );
 *
 * const withExecution = (backend: Kernel.Interface) =>
 *   Session.layer.pipe(
 *     Layer.provide(Layer.succeed(Kernel.Service, backend)),
 *     Layer.provideMerge(host),
 *   );
 * ```
 */
export * as Catalog from "./Catalog.ts";
export * as Notebook from "./Notebook.ts";
export * as Kernel from "./Kernel.ts";
export * as Session from "./Session.ts";
