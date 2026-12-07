/**
 * The marimo host, running in Pyodide inside the extension host.
 *
 * The host is marimo's own `marimo._core`, served by `marimo_lsp.wasm`. This
 * module loads the Pyodide bundle once per window, starts the host, and
 * offers its two halves:
 *
 * - The protocol: `call` answers an operation as `{status, body}`, and
 *   `subscribe` follows the catalog or one notebook's stream. `Http.ts`
 *   serves both over HTTP.
 * - The extension's own bridge, for what the protocol leaves to the host:
 *   opening a VS Code document as a notebook, mirroring it, choosing the
 *   Python its kernel runs in, and the file codec.
 *
 * VS Code owns each document, so the host asks it to apply a remote edit or
 * save. Those requests arrive on `documentRequests`, and the binding answers
 * them.
 *
 * Kernels run natively in the selected Python, through `Processes`.
 */
import * as NodeFs from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import type * as Schemas from "@marimo-team/host-protocol/Schemas";
import {
  Context,
  Data,
  Deferred,
  Effect,
  Layer,
  Queue,
  Scope,
  Stream,
} from "effect";
import type { loadPyodide as LoadPyodide } from "pyodide";

import { Processes } from "../wasm/Processes.ts";

/** A notebook's id. The host mints it when a document opens. */
export type NotebookId = typeof Schemas.NotebookId.Type;

/** A cell as the host mirror and the codec exchange it. */
export interface Cell {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
}

/** A notebook's cells and app config, as VS Code holds them. */
export interface Contents {
  readonly cells: ReadonlyArray<Cell>;
  readonly app_config: Readonly<Record<string, unknown>>;
}

/** A notebook file, as marimo's parser reads it. */
export interface File extends Contents {
  readonly header: string | null;
}

/** Where `runtime.start` runs a notebook's kernel. */
export interface Environment {
  readonly executable: string;
  readonly working_directory: string;
}

/** The host's answer to a call: an HTTP status and its encoded body. */
export interface Reply {
  readonly status: number;
  readonly body: unknown;
}

/** A request from the host that only VS Code can carry out. */
export type DocumentRequest = Data.TaggedEnum<{
  /** Make the document hold `contents`, as a remote `notebook.edit` asks. */
  ApplyEdit: {
    readonly notebookId: NotebookId;
    readonly contents: Contents;
    readonly requestId: string;
    readonly reply: Deferred.Deferred<boolean>;
  };
  /** Save the document, as a remote `notebook.save` asks. */
  Save: {
    readonly notebookId: NotebookId;
    readonly reply: Deferred.Deferred<boolean>;
  };
}>;
export const DocumentRequest = Data.taggedEnum<DocumentRequest>();

export class CodecError extends Data.TaggedError("Bridge.CodecError")<{
  readonly filename: string;
  readonly cause: unknown;
}> {}

export interface SubscribeOptions {
  readonly notebookId?: NotebookId | undefined;
  readonly cursor?: string | undefined;
  readonly kinds?: string | undefined;
  readonly runId?: string | undefined;
  readonly attachment?:
    | {
        readonly identity?: string | undefined;
        readonly kind?: string | undefined;
        readonly name?: string | undefined;
      }
    | undefined;
}

export interface Interface {
  /** Serves one protocol operation. */
  readonly call: (call: unknown) => Effect.Effect<Reply>;
  /**
   * Opens a stream in `scope`. The reply says whether the host accepted it;
   * when it did, `events` yields each encoded event until the scope closes.
   */
  readonly subscribe: (
    options: SubscribeOptions,
  ) => Effect.Effect<
    { readonly reply: Reply; readonly events: Stream.Stream<unknown> },
    never,
    Scope.Scope
  >;
  /** Adds a VS Code document to the host and returns its notebook id. */
  readonly open: (options: {
    readonly path: string | null;
    readonly name: string;
    readonly contents: Contents;
  }) => Effect.Effect<NotebookId>;
  /** Mirrors the document's whole state into the host. */
  readonly replace: (
    notebookId: NotebookId,
    contents: Contents,
    requestId?: string,
  ) => Effect.Effect<void>;
  readonly markSaved: (notebookId: NotebookId) => Effect.Effect<void>;
  readonly setEnvironment: (
    notebookId: NotebookId,
    environment: Environment,
  ) => Effect.Effect<void>;
  readonly close: (notebookId: NotebookId) => Effect.Effect<void>;
  readonly decode: (
    source: string,
    filename: string,
  ) => Effect.Effect<File, CodecError>;
  readonly encode: (
    file: File,
    filename: string,
  ) => Effect.Effect<string, CodecError>;
  readonly documentRequests: Queue.Dequeue<DocumentRequest>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/HostBridge",
) {}

interface PyBridge {
  readonly call: (raw: string) => Promise<string>;
  readonly subscribe: (
    subscriptionId: string,
    notebookId: NotebookId | undefined,
    cursor: string | undefined,
    kinds: string | undefined,
    runId: string | undefined,
    emit: (event: string) => void,
    attachment: string | undefined,
  ) => Promise<string>;
  readonly unsubscribe: (subscriptionId: string) => void;
  readonly open_notebook: (raw: string) => Promise<NotebookId>;
  readonly replace: (
    notebookId: NotebookId,
    raw: string,
    requestId: string | undefined,
  ) => void;
  readonly mark_saved: (notebookId: NotebookId) => void;
  readonly set_environment: (notebookId: NotebookId, raw: string) => void;
  readonly close_notebook: (notebookId: NotebookId) => void;
  readonly handle_kernel_bytes: (processId: string, chunk: Uint8Array) => void;
  readonly handle_kernel_exit: (
    processId: string,
    code: number | undefined,
    signal: string | undefined,
    stderr: string | undefined,
  ) => void;
  readonly close: () => void;
  readonly destroy: () => void;
}

interface PyModule {
  readonly create_host: (
    processes: object,
    documents: object,
    name: string,
  ) => PyBridge;
  readonly decode: (source: string, filename: string) => string;
  readonly encode: (raw: string, filename: string) => string;
  readonly destroy: () => void;
}

interface BytesProxy {
  readonly toJs: () => unknown;
  readonly destroy: () => void;
}

function takeBytes(value: Uint8Array | BytesProxy): Uint8Array {
  if (value instanceof Uint8Array) return value;
  const converted = value.toJs();
  value.destroy();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Python bytes convert to one
  return converted as Uint8Array;
}

const WASM_DIR = NodePath.join(__dirname, "..", "bundled", "wasm");

const loadModule = Effect.fn("Bridge.loadModule")(function* (
  log: (line: string) => void,
) {
  const require = NodeModule.createRequire(__filename);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the bundle's own export
  const { loadPyodide } = require("../bundled/wasm/pyodide.js") as {
    loadPyodide: typeof LoadPyodide;
  };
  const pyodide = yield* Effect.promise(() =>
    loadPyodide({ indexURL: WASM_DIR, stdout: log, stderr: log }),
  );
  pyodide.FS.writeFile(
    "/marimo-lsp-site-packages.zip",
    NodeFs.readFileSync(NodePath.join(WASM_DIR, "site-packages.zip")),
  );
  pyodide.runPython(`
import shutil
import sysconfig
shutil.unpack_archive("/marimo-lsp-site-packages.zip", sysconfig.get_path("purelib"))
`);
  // marimo_lsp.wasm's surface, which Pyodide cannot type.
  const module: PyModule = pyodide.pyimport("marimo_lsp.wasm");
  return module;
});

/**
 * Starts the host when the layer is built, and stops every kernel and stream
 * when it is released.
 */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const context = yield* Effect.context();
    const runFork = Effect.runForkWith(context);
    const requests = yield* Queue.unbounded<DocumentRequest>();
    const ask = (
      make: (reply: Deferred.Deferred<boolean>) => DocumentRequest,
    ) =>
      Effect.runPromiseWith(context)(
        Effect.gen(function* () {
          const reply = yield* Deferred.make<boolean>();
          yield* Queue.offer(requests, make(reply));
          return yield* Deferred.await(reply);
        }),
      );

    const module = yield* loadModule((line) => {
      runFork(
        Effect.logDebug(line).pipe(Effect.annotateLogs("source", "pyodide")),
      );
    });

    let bridge: PyBridge | undefined;
    const processes = new Processes({
      stdout: (processId, chunk) =>
        bridge?.handle_kernel_bytes(processId, chunk),
      exited: (processId, code, signal, stderr) =>
        bridge?.handle_kernel_exit(
          processId,
          code ?? undefined,
          signal ?? undefined,
          stderr,
        ),
    });
    const created = yield* Effect.acquireRelease(
      Effect.sync(() =>
        module.create_host(
          {
            spawn: (id: string, executable: string, cwd: string) =>
              processes.spawn(id, executable, cwd),
            write: (id: string, chunk: Uint8Array | BytesProxy) =>
              processes.write(id, takeBytes(chunk)),
            close: (id: string) => processes.close(id),
          },
          {
            apply_edit: (
              notebookId: NotebookId,
              raw: string,
              requestId: string,
            ): Promise<boolean> =>
              ask((reply) =>
                DocumentRequest.ApplyEdit({
                  notebookId,
                  contents: JSON.parse(raw),
                  requestId,
                  reply,
                }),
              ),
            save: (notebookId: NotebookId): Promise<boolean> =>
              ask((reply) => DocumentRequest.Save({ notebookId, reply })),
          },
          "VS Code",
        ),
      ),
      (created) =>
        Effect.sync(() => {
          try {
            // The host writes each kernel's last frame before it closes it.
            created.close();
          } finally {
            processes.closeAll();
            created.destroy();
            module.destroy();
          }
        }),
    );
    bridge = created;

    const call = Effect.fn("Bridge.call")(function* (request: unknown) {
      const raw = yield* Effect.promise(() =>
        created.call(JSON.stringify(request)),
      );
      return JSON.parse(raw);
    });

    let subscriptions = 0;
    const subscribe = Effect.fn("Bridge.subscribe")(function* (
      options: SubscribeOptions,
    ) {
      const id = `s${++subscriptions}`;
      const events = yield* Queue.unbounded<unknown>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => created.unsubscribe(id)),
      );
      const raw = yield* Effect.promise(() =>
        created.subscribe(
          id,
          options.notebookId,
          options.cursor,
          options.kinds,
          options.runId,
          (event) => Queue.offerUnsafe(events, JSON.parse(event)),
          options.attachment ? JSON.stringify(options.attachment) : undefined,
        ),
      );
      return { reply: JSON.parse(raw), events: Stream.fromQueue(events) };
    });

    const open = Effect.fn("Bridge.open")(function* (options: {
      readonly path: string | null;
      readonly name: string;
      readonly contents: Contents;
    }) {
      return yield* Effect.promise(() =>
        created.open_notebook(JSON.stringify(options)),
      );
    });

    const replace = Effect.fn("Bridge.replace")(function* (
      notebookId: NotebookId,
      contents: Contents,
      requestId?: string,
    ) {
      yield* Effect.sync(() =>
        created.replace(notebookId, JSON.stringify(contents), requestId),
      );
    });

    const markSaved = Effect.fn("Bridge.markSaved")(function* (
      notebookId: NotebookId,
    ) {
      yield* Effect.sync(() => created.mark_saved(notebookId));
    });

    const setEnvironment = Effect.fn("Bridge.setEnvironment")(function* (
      notebookId: NotebookId,
      environment: Environment,
    ) {
      yield* Effect.sync(() =>
        created.set_environment(notebookId, JSON.stringify(environment)),
      );
    });

    const close = Effect.fn("Bridge.close")(function* (notebookId: NotebookId) {
      yield* Effect.sync(() => created.close_notebook(notebookId));
    });

    const decode = Effect.fn("Bridge.decode")(function* (
      source: string,
      filename: string,
    ) {
      return yield* Effect.try({
        try: () => JSON.parse(module.decode(source, filename)),
        catch: (cause) => new CodecError({ filename, cause }),
      });
    });

    const encode = Effect.fn("Bridge.encode")(function* (
      file: File,
      filename: string,
    ) {
      return yield* Effect.try({
        try: () => module.encode(JSON.stringify(file), filename),
        catch: (cause) => new CodecError({ filename, cause }),
      });
    });

    return Service.of({
      call,
      subscribe,
      open,
      replace,
      markSaved,
      setEnvironment,
      close,
      decode,
      encode,
      documentRequests: requests,
    });
  }),
);
