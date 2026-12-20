/**
 * Observes and edits a notebook on its host.
 * @module
 */
import type * as Protocol from "@marimo-team/host-protocol/Notebook";
import type * as Problems from "@marimo-team/host-protocol/Problems";
import type * as S from "@marimo-team/host-protocol/Schemas";
import { Cause, Effect, HashMap, Option, type Scope, Stream } from "effect";

import * as Events from "./internal/Events.ts";
import * as Http from "./internal/Http.ts";

/** A scoped connection to one notebook, acquired with `host.attach(id)`. */
export interface Handle {
  readonly id: typeof S.NotebookId.Type;
  /** Emits the current snapshot and subsequent host-confirmed revisions. */
  readonly changes: Stream.Stream<Model, Http.ConnectionError>;
  /**
   * Applies a batch atomically without waiting for `changes`.
   *
   * Use a fresh key per batch and reuse it only to retry that batch.
   */
  readonly edit: (
    changes: readonly (typeof S.Change.Type)[],
    options: { readonly idempotencyKey: string },
  ) => Effect.Effect<typeof S.EditResponse.Type, EditError>;
}

type EditError =
  | typeof Problems.Mutation.Type
  | Problems.UnauthorizedProblem
  | Problems.PreconditionFailedProblem
  | Http.ConnectionError;

/** A snapshot of one notebook, without any pending editor changes. */
interface Model {
  /** Absent after a reset until the host finishes sending a fresh snapshot. */
  readonly document: Option.Option<typeof S.Document.Type>;
  /** Look up cells by ID in the order given by `document.order`. */
  readonly cells: HashMap.HashMap<typeof S.CellId.Type, typeof S.Cell.Type>;
}

/** Opens a shared stream and waits for its first snapshot. */
export const make = Effect.fn("Notebook.make")(function* (
  client: Http.Client,
  id: typeof S.NotebookId.Type,
  options: { readonly onStreamFailure: Effect.Effect<void> },
): Effect.fn.Return<Handle, Http.ConnectionError, Scope.Scope> {
  const params = { notebookId: id };
  const events = Events.follow((headers) =>
    client.Notebook.events({
      params,
      query: { kinds: "cell,document" },
      headers,
      responseMode: "response-only",
    }).pipe(Effect.flatMap(Http.notebookEvents)),
  );

  const models = events.pipe(
    snapshots,
    // A failed stream can still replay its last snapshot.
    Stream.onError((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : options.onStreamFailure,
    ),
  );

  const changes = yield* Events.share(models, `notebook ${id}`);

  const edit = Effect.fn("Notebook.edit")(
    (
      changes: readonly (typeof S.Change.Type)[],
      headers: { readonly idempotencyKey: string },
    ) =>
      client.Notebook.edit({ params, headers, payload: { changes } }).pipe(
        Effect.timeout(Http.idleTimeout),
        Effect.scoped,
        Effect.catchTag(
          ["HttpClientError", "SchemaError", "TimeoutError"],
          (cause) =>
            new Http.ConnectionError({
              message: "Could not confirm the notebook edit.",
              cause,
            }),
        ),
      ),
  );

  return { id, changes, edit };
});

const initial: Model = {
  document: Option.none(),
  cells: HashMap.empty(),
};

/**
 * Stages live cell changes until the document that completes the edit arrives.
 * Snapshots and replays arrive together and end with `ready`.
 */
function snapshots(
  events: Stream.Stream<readonly Protocol.StreamEvent[], Http.ConnectionError>,
) {
  return Stream.mapAccum(
    events,
    () => initial,
    (model, batch) => {
      const next = batch.reduce(update, model);

      switch (batch.at(-1)?.event) {
        case "ready":
        case "document":
        case "reset":
          return [next, [next]] as const;

        default:
          return [next, []] as const;
      }
    },
  );
}

function update(model: Model, event: Protocol.StreamEvent): Model {
  switch (event.event) {
    case "reset":
      return initial;

    case "document":
      return { ...model, document: Option.some(event.data.document) };

    case "cell": {
      const cell = event.data.cell;

      return {
        ...model,
        cells: HashMap.set(model.cells, cell.id, cell),
      };
    }

    case "cell.removed":
      return {
        ...model,
        cells: HashMap.remove(model.cells, event.data.id),
      };

    default:
      return model;
  }
}
