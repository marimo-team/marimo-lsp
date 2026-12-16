/**
 * Provides the experimental notebook host's client APIs.
 * @module
 *
 * Use `Catalog.Client` to find notebooks and `Notebook.Client` to edit them.
 * The notebook handlers use the catalog client to publish listing changes.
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
 * const host = Notebook.layer.pipe(
 *   Layer.provideMerge(Catalog.layer),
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
