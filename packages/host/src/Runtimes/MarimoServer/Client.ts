/**
 * Speaks the marimo host protocol to a single notebook on a private server.
 * @module
 */
import { Host, type Schemas } from "@marimo-team/host-protocol";
import { Data, Effect, Equal, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";

type Cell = typeof Schemas.Cell.Type;

// A run can finish or a prompt can close while a cancel or reply is in transit.
const ignoreFinished = {
  ConflictProblem: () => Effect.void,
  NotFoundProblem: () => Effect.void,
};

/**
 * Reports a failure to start or use a marimo server.
 *
 * Notebook clients can see `message`. Omit credentials and private diagnostics.
 */
export class Unavailable extends Data.TaggedError("Runtimes.Unavailable")<{
  readonly message: string;
}> {}

/** Connection details returned by the application for one runtime. */
export interface Server {
  /** The server root URL, such as `http://127.0.0.1:2718`. */
  readonly url: string;
  /** The raw bearer token for the host API. */
  readonly token: string;
}

/** Starts or reuses the notebook's kernel and opens its event stream. */
export const connect = Effect.fn("MarimoServer.connect")(function* (
  server: Server & { readonly sessionId?: string },
) {
  const httpClient = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    ),
    HttpClient.mapRequest((request) => {
      const authenticated = HttpClientRequest.bearerToken(request, server.token);

      // TODO(MO-9173): Drop this header once marimo supports input() without an editor session.
      if (server.sessionId === undefined) {
        return authenticated;
      }

      return HttpClientRequest.setHeader(authenticated, "Marimo-Session-Id", server.sessionId);
    }),
  );

  const client = yield* HttpApiClient.makeWith(Host.Api, {
    httpClient,
    baseUrl: server.url.replace(/\/$/, "") + "/api/marimo/v1",
  });

  const catalog = yield* client.Host.events({ headers: {}, query: { kinds: "notebook" } });
  const snapshot = yield* catalog.pipe(
    Stream.takeUntil((event) => event.event === "ready"),
    Stream.filter((event) => event.event === "notebook"),
    Stream.runCollect,
  );

  if (snapshot.length !== 1) {
    return yield* new Unavailable({ message: "Expected a marimo server with one notebook." });
  }

  const params = { notebookId: snapshot[0].data.notebook.id };
  let sequence = 0;
  const mutation = (idempotencyKey = `request_${++sequence}`) => ({
    params,
    headers: { idempotencyKey },
  });

  const notebook = client.Notebook;
  const started = yield* notebook.start({ ...mutation(), payload: {} });
  const openEvents = (kinds: string) =>
    notebook.events({
      params,
      headers: {},
      query: { kinds },
      sseOptions: { maxEventSize: Infinity },
    });

  /**
   * Applies the submitted document in one edit and returns the server revisions to run.
   *
   * Python can edit the notebook between runs. Use a fresh snapshot so that
   * each edit checks the same revision we used to compute the changes.
   */
  const syncDocument = Effect.fn("MarimoServer.syncDocument")(function* (
    cells: ReadonlyArray<Cell>,
    requested: ReadonlyArray<typeof Schemas.CellId.Type>,
  ) {
    const stream = yield* openEvents("cell,document");

    const serverCells = new Map<typeof Schemas.CellId.Type, Cell>();
    let document: typeof Schemas.Document.Type | undefined;
    const documentEvents = yield* stream.pipe(
      Stream.takeUntil((event) => event.event === "ready"),
      Stream.runCollect,
    );

    for (const event of documentEvents) {
      if (event.event === "cell") serverCells.set(event.data.cell.id, event.data.cell);
      if (event.event === "document") document = event.data.document;
    }

    if (!document) {
      return yield* new Unavailable({ message: "The server did not return its document." });
    }

    const changes: Array<typeof Schemas.Change.Type> = [];
    const order = cells.map((cell) => cell.id);
    const unchangedEtags = new Map<typeof Schemas.CellId.Type, typeof Schemas.Etag.Type>();

    for (const { id, code, name, config } of cells) {
      if (code === null) {
        return yield* new Unavailable({ message: "Cannot run a cell without its source." });
      }

      const cell = { id, code, name, config };
      const old = serverCells.get(id);
      serverCells.delete(id);
      if (!old) {
        changes.push({ kind: "create_cell", cell });
      } else if (old.code !== code || old.name !== name || !Equal.equals(old.config, config)) {
        changes.push({ kind: "replace_cell", cell, base_etag: old.etag });
      } else {
        unchangedEtags.set(id, old.etag);
      }
    }

    for (const cell of serverCells.values()) {
      changes.push({ kind: "delete_cell", id: cell.id, base_etag: cell.etag });
    }

    if (!Equal.equals(order, document.order)) {
      changes.push({ kind: "set_order", order, base_etag: document.order_etag });
    }

    let edited;
    if (changes.length > 0) {
      edited = yield* notebook.edit({ ...mutation(), payload: { changes } });
    }

    const runCells = [];
    for (const id of requested) {
      const etag = edited?.cells[id]?.etag ?? unchangedEtags.get(id);
      if (!etag) {
        return yield* new Unavailable({
          message: `The server did not return a revision for cell ${id}.`,
        });
      }
      runCells.push({ id, etag });
    }
    return runCells;
  });

  const run = (id: typeof Schemas.RunId.Type, cells: typeof Schemas.RunRequest.Type.cells) =>
    notebook.run({ ...mutation(id), payload: { cells } });

  const execute = (id: typeof Schemas.RunId.Type, code: string) =>
    notebook.execute({ ...mutation(id), payload: { code } });

  const reply = (inputId: typeof Schemas.ItemId.Type, value: string) =>
    notebook
      .reply({ ...mutation(), params: { ...params, inputId }, payload: { value } })
      .pipe(Effect.catchTags(ignoreFinished));

  const cancel = (key: string, runId: typeof Schemas.RunId.Type) =>
    notebook
      .cancel({ ...mutation(key), params: { ...params, runId } })
      .pipe(Effect.catchTags(ignoreFinished));

  const interrupt = (key: string) => notebook.interrupt(mutation(key));

  return {
    runtime: started.body.id,
    events: yield* openEvents("runtime,cell,run,execution,output,console,input,variable"),
    syncDocument,
    run,
    execute,
    reply,
    cancel,
    interrupt,
  };
});

export type Connection = Effect.Success<ReturnType<typeof connect>>;

type RunError = Effect.Error<ReturnType<Connection["syncDocument" | "run" | "execute"]>>;

/** Returns a message for a rejected run, or `undefined` if the session must end. */
export function rejectionMessage(error: RunError) {
  if (error instanceof Unavailable) return error.message;
  if ("title" in error) return error.detail ?? error.title;
  return undefined;
}
