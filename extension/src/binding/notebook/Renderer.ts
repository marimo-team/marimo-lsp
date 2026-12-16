/**
 * Routes renderer requests to the notebook editor that sent them.
 *
 * @module
 *
 * Each split editor has its own RPC server and shares the notebook's widgets.
 * A webview reload replaces that editor's subscription. Closing the notebook
 * releases every connection for that document.
 */
import type { Kernel } from "@marimo-team/host";
import {
  Effect,
  Equal,
  Exit,
  Latch,
  Layer,
  Option,
  Queue,
  Schema,
  ScopedCache,
  Stream,
} from "effect";
import { type RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../../constants.ts";
import type * as Notebooks from "../../platform/Notebooks.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as RendererProtocol from "../../renderer/Protocol.ts";
import * as OpenNotebooks from "./OpenNotebooks.ts";
import * as RendererImages from "./RendererImages.ts";

// VS Code accepts arbitrary messages. Check the RPC envelope here and let
// the server validate each method's payload.
const requestIdSchema = Schema.Union([Schema.String, Schema.Number]);
const decodeClientFrame = Schema.decodeUnknownOption(
  Schema.TaggedUnion({
    Request: {
      id: requestIdSchema,
      tag: Schema.String,
      payload: Schema.Unknown,
      headers: Schema.Array(
        Schema.mutable(Schema.Tuple([Schema.String, Schema.String])),
      ),
    },
    Interrupt: { requestId: requestIdSchema },
  }),
);

const mapKernelError = Effect.mapError(
  (error: Kernel.Error) =>
    new RendererProtocol.RequestError({ message: error.message }),
);

interface Connection {
  readonly frames: Queue.Enqueue<RpcMessage.FromClientEncoded>;
  /** A request can open the connection before the webview subscribes to WatchWidgets. */
  watchId: Option.Option<RpcMessage.RequestEncoded["id"]>;
}

const connect = Effect.fn("Renderer.connect")(function* (
  editor: vscode.NotebookEditor,
  messaging: Notebooks.RendererMessaging,
) {
  const code = yield* VsCode.Service;
  const notebooks = yield* OpenNotebooks.Service;
  const widgets = yield* notebooks.widgets(editor);
  const images = yield* RendererImages.make(editor.notebook);

  // A function can return before the webview's first WatchWidgets request.
  // Subscribe before accepting requests so that its result is never lost.
  const events = yield* widgets.subscribe;
  const visible = yield* Latch.make();
  yield* code.window.visibleNotebookEditorsChanges.pipe(
    Stream.runForEach((editors) =>
      editors.includes(editor) ? visible.open : visible.close,
    ),
    Effect.forkScoped,
  );

  const handlers = yield* RendererProtocol.Rpcs.toHandlers({
    NavigateToCell: Effect.fn("Renderer.navigateToCell")(function* ({
      cellId,
    }) {
      // Pasted and moved cells can have stale IDs in their VS Code metadata.
      const model = yield* Stream.runHead(notebooks.observe(editor.notebook));
      const cell = Option.getOrUndefined(model)?.cells.find(
        (entry) => entry.id === cellId,
      )?.cell;
      if (!cell || cell.index < 0) {
        return;
      }

      editor.revealRange(
        new code.NotebookRange(cell.index, cell.index + 1),
        code.NotebookEditorRevealType.InCenter,
      );
    }),

    SaveImage: images.saveImage,
    GetImageData: images.getImageData,

    // Pause delivery while covered. A fresh snapshot would omit removals and
    // function results that arrived while this webview was hidden.
    WatchWidgets: () => events.pipe(Stream.tap(() => visible.await)),

    SetUIElementValues: (payload) =>
      widgets.setUIElementValues(payload).pipe(mapKernelError),
    SendModelValue: (payload) =>
      widgets.sendModelValue(payload).pipe(mapKernelError),
    InvokeFunction: (payload) =>
      widgets.invokeFunction(payload).pipe(mapKernelError),
  });

  // Each server has one client, so its ID is local to this editor.
  const clientId = 0;
  const frames = yield* Queue.unbounded<RpcMessage.FromClientEncoded>();
  const protocol = RpcServer.Protocol.of({
    run: (write) =>
      Queue.take(frames).pipe(
        Effect.flatMap((frame) => write(clientId, frame)),
        Effect.forever,
      ),
    disconnects: yield* Queue.unbounded<number>(),
    send: (_, frame) =>
      messaging.postMessage(frame, editor).pipe(
        Effect.catchReasons("Notebooks.RendererMessagingError", {
          NotDelivered: () => Effect.void,
          Rejected: ({ cause }) =>
            Effect.logWarning("VS Code rejected a renderer message").pipe(
              Effect.annotateLogs({ cause }),
            ),
        }),
      ),
    end: () => Effect.void,
    clientIds: Effect.succeed(new Set([clientId])),
    initialMessage: Effect.succeed(Option.none()),
    supportsAck: false,
    supportsTransferables: false,
    supportsSpanPropagation: false,
    supportsNotifications: false,
    codecFor: RpcSerialization.json.codecFor,
  });

  yield* RpcServer.make(RendererProtocol.Rpcs).pipe(
    Effect.provideContext(handlers),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const connection: Connection = { frames, watchId: Option.none() };
  return connection;
});

/** Listens for renderer messages and opens a connection on each editor's first request. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const code = yield* VsCode.Service;
    const messaging = yield* code.notebooks.createRendererMessaging(
      RendererProtocol.rendererId,
    );
    const messages = yield* messaging.subscribeMessages;
    const closedNotebooks = yield* code.workspace.subscribeNotebookCloses;

    const connections = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: (editor: vscode.NotebookEditor) => connect(editor, messaging),
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Infinity : 0),
    });

    yield* closedNotebooks.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (document) {
          for (const editor of yield* ScopedCache.keys(connections)) {
            if (editor.notebook === document) {
              yield* ScopedCache.invalidate(connections, editor);
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

    yield* messages.pipe(
      Stream.runForEach(
        Effect.fnUntraced(
          function* ({ editor, message }) {
            if (
              editor.notebook.notebookType !== NOTEBOOK_TYPE ||
              editor.notebook.isClosed
            ) {
              return;
            }

            const decoded = decodeClientFrame(message);
            if (Option.isNone(decoded)) {
              return;
            }

            const frame = decoded.value;
            const key = Equal.byReferenceUnsafe(editor);
            if (frame._tag === "Interrupt") {
              // Only the active watch can close this connection. An old webview
              // may still send its final interrupt after a reload.
              const current = yield* ScopedCache.getOption(connections, key);
              if (Option.isNone(current)) {
                return;
              }

              if (Option.contains(current.value.watchId, frame.requestId)) {
                yield* ScopedCache.invalidate(connections, key);
              } else {
                yield* Queue.offer(current.value.frames, frame);
              }
              return;
            }

            const startsWatch =
              frame.tag === RendererProtocol.WatchWidgets._tag;
            if (startsWatch) {
              // Keep any requests that arrived before the first watch.
              yield* ScopedCache.invalidateWhen(
                connections,
                key,
                (connection) => Option.isSome(connection.watchId),
              );
            }

            const connection = yield* ScopedCache.get(connections, key);
            if (startsWatch) {
              connection.watchId = Option.some(frame.id);
            }

            yield* Queue.offer(connection.frames, frame);
          },
          Effect.ignore({ log: true }),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);
