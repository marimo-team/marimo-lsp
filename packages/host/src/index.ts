/**
 * Embeds a notebook host in the current application.
 * @module
 *
 * Use `Host.Service` to register projects and notebooks. Registration is lazy.
 * Supply `Layer.succeed(Host.Storage, storage)` to read initial contents on
 * first access and write snapshots on explicit saves. Without storage, new
 * notebooks start empty and saves stay in SQLite.
 *
 * @example
 * ```ts
 * import { SqliteClient } from "@effect/sql-sqlite-node";
 * import * as Host from "@marimo-team/host";
 * import { Layer } from "effect";
 * import { Digest, SecureRandom } from "effect/crypto";
 *
 * const host = Host.layer.pipe(
 *   Layer.provide([
 *     SqliteClient.layer({ filename: ":memory:" }),
 *     Digest.layerWebCrypto,
 *     SecureRandom.layerWebCrypto,
 *   ]),
 * );
 * ```
 */
import { Layer } from "effect";

import * as Catalog from "./Catalog.ts";
import * as Notebook from "./Notebook.ts";

export { type Interface, Service } from "./Host.ts";
export { type Contents, Storage } from "./Storage.ts";

/** Shares the catalog and notebook state across the lifetime of the host. */
export const layer = Notebook.layer.pipe(Layer.provideMerge(Catalog.layer));
