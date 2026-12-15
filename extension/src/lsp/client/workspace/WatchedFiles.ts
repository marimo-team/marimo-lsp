/**
 * Forwards file changes requested by the language server.
 * @module
 */
import { Effect, Layer, Scope, ScopedCache, Stream } from "effect";

import * as VsCode from "../../../platform/VsCode.ts";
import * as Scoped from "../../../platform/VsCode/Scoped.ts";
import * as Lsp from "../../Lsp.ts";
import * as Protocol from "../Protocol.ts";

/** Advertises dynamic registration for workspace glob patterns. */
export function onBuildClientCapabilities(draft: Lsp.ClientCapabilities) {
  draft.workspace ??= {};
  draft.workspace.didChangeWatchedFiles = { dynamicRegistration: true };
}

/** Installs the handlers before the server can request watchers during startup. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const protocol = yield* Protocol.Service;
    // Pyrefly adds patterns in batches under the same registration ID.
    // Keep every batch alive until that ID is removed or the connection closes.
    const registrations = yield* ScopedCache.make({
      capacity: Infinity,
      lookup: (_id: string) => Effect.scope,
    });
    const method = Lsp.method("workspace/didChangeWatchedFiles");

    const watch = Effect.fnUntraced(function* (
      options: Lsp.DidChangeWatchedFilesRegistrationOptions,
    ) {
      for (const watcher of options.watchers) {
        // We only advertise string patterns, not relative patterns with a base URI.
        if (typeof watcher.globPattern !== "string") {
          continue;
        }
        const files = yield* code.workspace.createFileSystemWatcher(
          watcher.globPattern,
        );
        for (const [event, kind, type] of [
          [files.onDidCreate, Lsp.WatchKind.Create, Lsp.FileChangeType.Created],
          [files.onDidChange, Lsp.WatchKind.Change, Lsp.FileChangeType.Changed],
          [files.onDidDelete, Lsp.WatchKind.Delete, Lsp.FileChangeType.Deleted],
        ] as const) {
          if (watcher.kind !== undefined && !(watcher.kind & kind)) {
            continue;
          }

          const changes = yield* Scoped.subscribeEvent(event);
          yield* changes.pipe(
            Stream.runForEach((uri) =>
              protocol.notify(method, {
                changes: [{ uri: uri.toString(), type }],
              }),
            ),
            Effect.ignore({ log: true }),
            Effect.forkScoped,
          );
        }
      }
    });

    yield* protocol.onRequest(
      Lsp.method("client/registerCapability"),
      (params) =>
        Effect.forEach(
          params.registrations,
          (registration) => {
            if (registration.method !== method.method) {
              return Effect.void;
            }
            return Effect.flatMap(
              ScopedCache.get(registrations, registration.id),
              (scope) =>
                Scope.provide(watch(registration.registerOptions), scope),
            );
          },
          { discard: true },
        ),
    );
    yield* protocol.onRequest(
      Lsp.method("client/unregisterCapability"),
      (params) =>
        Effect.forEach(
          params.unregisterations,
          (registration) =>
            ScopedCache.invalidate(registrations, registration.id),
          { discard: true },
        ),
    );
  }),
);
