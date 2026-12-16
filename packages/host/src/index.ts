/**
 * Provides the experimental notebook host's client APIs.
 * @module
 *
 * Use `Catalog.Client` to find notebooks and `Notebook.Client` to edit them.
 * Build both layers together so they share a catalog and a database.
 *
 * The example uses an in-memory database. To keep notebooks across host
 * restarts, supply a file path instead of `:memory:`.
 *
 * @example
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import { Catalog, Notebook } from "@marimo-team/host";
 * import { Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 *
 * const host = Layer.merge(Catalog.layer, Notebook.layer).pipe(
 *   Layer.provide([
 *     SqliteClient.layer({ filename: ":memory:" }),
 *     Digest.layerWebCrypto,
 *     SecureRandom.layerWebCrypto,
 *   ]),
 * );
 * ```
 */
export * as Catalog from "./Catalog.ts";
export * as Notebook from "./Notebook.ts";
