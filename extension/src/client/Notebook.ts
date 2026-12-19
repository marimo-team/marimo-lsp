/**
 * Tracks the document and cells confirmed by a notebook's host.
 * @module
 */
import type * as Protocol from "@marimo-team/host-protocol/Notebook";
import type * as S from "@marimo-team/host-protocol/Schemas";
import { HashMap, Option, Stream } from "effect";

import type * as Host from "./Host.ts";

/** A scoped connection to one notebook, acquired with `host.attach(id)`. */
export interface Handle {
  readonly id: typeof S.NotebookId.Type;
  /** Emits the current snapshot and subsequent host-confirmed revisions. */
  readonly changes: Stream.Stream<Model, Host.ConnectionError>;
}

/** A snapshot of one notebook, without any pending editor changes. */
export interface Model {
  /** Absent after a reset until the host finishes sending a fresh snapshot. */
  readonly document: Option.Option<typeof S.Document.Type>;
  /** Look up cells by ID in the order given by `document.order`. */
  readonly cells: HashMap.HashMap<typeof S.CellId.Type, typeof S.Cell.Type>;
}

const initial: Model = {
  document: Option.none(),
  cells: HashMap.empty(),
};

/**
 * Stages live cell changes until the document that completes the edit arrives.
 * Snapshots and replays arrive together and end with `ready`.
 */
export function changes(
  events: Stream.Stream<readonly Protocol.StreamEvent[], Host.ConnectionError>,
) {
  return events.pipe(
    Stream.mapAccum(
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
    ),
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
