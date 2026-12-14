/**
 * Forwards file changes requested by the language server.
 * @module
 */
import { Effect, FiberMap, Layer, Stream } from "effect";
import * as Lsp from "vscode-languageserver-protocol";

import * as VsCode from "../../../platform/VsCode.ts";
import * as Scoped from "../../../platform/VsCode/Scoped.ts";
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
    const registrations = yield* FiberMap.make<string>();
    const method = Lsp.DidChangeWatchedFilesNotification;

    // Each registration owns its watchers until the server removes it or disconnects.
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
              protocol.notify(method.type, {
                changes: [{ uri: uri.toString(), type }],
              }),
            ),
            Effect.ignore({ log: true }),
            Effect.forkScoped,
          );
        }
      }
      return yield* Effect.never;
    }, Effect.scoped);

    yield* protocol.onRequest(Lsp.RegistrationRequest.type, (params) =>
      Effect.forEach(
        params.registrations,
        (registration) => {
          if (registration.method !== method.method) {
            return Effect.void;
          }
          return FiberMap.run(
            registrations,
            registration.id,
            watch(registration.registerOptions),
          );
        },
        { discard: true },
      ),
    );
    yield* protocol.onRequest(Lsp.UnregistrationRequest.type, (params) =>
      Effect.forEach(
        params.unregisterations,
        (registration) => FiberMap.remove(registrations, registration.id),
        { discard: true },
      ),
    );
  }),
);
