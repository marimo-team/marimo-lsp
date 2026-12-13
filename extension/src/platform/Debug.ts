/**
 * Hosts inline debug adapters in VS Code.
 *
 * @module
 */
import { Context, Data, Effect, Layer, type Scope } from "effect";
// oxlint-disable-next-line marimo/vscode-type-only
import * as vscode from "vscode";

import * as Scoped from "./VsCode/Scoped.ts";

export const debugType = "marimo";

/** Reports a failure to start or configure a VS Code debug session. */
export class Error extends Data.TaggedError("Debug.Error")<{
  readonly message: string;
}> {}

/** A configured session stays active until VS Code or the adapter disconnects. */
export interface Session {
  readonly closed: Effect.Effect<void>;
  /** Returns false as soon as a disconnect starts. */
  readonly isActive: () => boolean;
}

/** Supplies the message handlers and lifetime of one inline adapter. */
export interface Adapter extends Session {
  readonly handleMessage: (message: vscode.DebugProtocolMessage) => void;
  readonly close: () => void;
  readonly ready: Effect.Effect<void, { readonly message: string }>;
}

type CreateAdapter = (
  send: (message: vscode.DebugProtocolMessage) => void,
) => Effect.Effect<Adapter, never, Scope.Scope>;

export interface Interface {
  /**
   * Starts a VS Code session and waits for the adapter to finish configuring it.
   *
   * The caller owns the scope. Closing it stops only this session.
   */
  readonly attach: (
    configuration: vscode.DebugConfiguration,
    createAdapter: CreateAdapter,
  ) => Effect.Effect<Session, Error, Scope.Scope>;
}

/** Starts debug sessions for notebook commands in this window. */
export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Debug",
) {}

/** Registers one adapter factory for all open marimo notebooks. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    // Only a pending attachment can supply an adapter. A workspace launch.json
    // cannot create one by specifying the same debug type.
    const pendingAdapters = new Map<
      string,
      (session: vscode.DebugSession) => vscode.DebugAdapter
    >();

    yield* Scoped.acquireDisposable(() =>
      vscode.debug.registerDebugAdapterDescriptorFactory(debugType, {
        createDebugAdapterDescriptor(session) {
          const key: unknown = session.configuration.marimoSession;
          if (typeof key !== "string") {
            return undefined;
          }
          const create = pendingAdapters.get(key);
          if (!create) {
            return undefined;
          }

          pendingAdapters.delete(key);
          return new vscode.DebugAdapterInlineImplementation(create(session));
        },
      }),
    );

    const attach = Effect.fn("Debug.attach")(function* (
      configuration: vscode.DebugConfiguration,
      createAdapter: CreateAdapter,
    ) {
      const emitter = yield* Scoped.acquireDisposable(
        () => new vscode.EventEmitter<vscode.DebugProtocolMessage>(),
      );
      const adapter = yield* createAdapter((message) => emitter.fire(message));

      const key = crypto.randomUUID();
      let session: vscode.DebugSession | undefined;

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          pendingAdapters.delete(key);
          const ownedSession = session;
          if (ownedSession) {
            yield* Effect.tryPromise(() =>
              vscode.debug.stopDebugging(ownedSession),
            ).pipe(Effect.timeout("2 seconds"), Effect.ignore({ log: true }));
          }
        }),
      );

      pendingAdapters.set(key, (created) => {
        session = created;
        return {
          onDidSendMessage: emitter.event,
          handleMessage: adapter.handleMessage,
          dispose: () => {
            session = undefined;
            adapter.close();
          },
        };
      });

      const start = Effect.tryPromise({
        try: () =>
          vscode.debug.startDebugging(undefined, {
            ...configuration,
            marimoSession: key,
          }),
        catch: (cause) =>
          new Error({
            message: `Could not start the debugger. ${String(cause)}`,
          }),
      }).pipe(
        Effect.filterOrFail(
          (started) => started,
          () => new Error({ message: "VS Code did not start the debugger." }),
        ),
      );
      const ready = adapter.ready.pipe(
        Effect.mapError((error) => new Error({ message: error.message })),
      );

      yield* Effect.all([start, ready], { concurrency: "unbounded" });
      return { closed: adapter.closed, isActive: adapter.isActive };
    });

    return Service.of({ attach });
  }),
);
