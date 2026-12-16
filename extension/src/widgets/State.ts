/**
 * Keeps the widget state shared by the editors of one notebook.
 *
 * @module
 *
 * A newly opened editor replays open models, UI element values, and UI element
 * messages. Custom model messages and function results go only to editors that
 * are already open.
 */
import { WidgetEvent } from "@marimo-team/host/Widgets";
import { HashMap, Option, Schema } from "effect";

/** The widgets a newly opened editor needs, keyed by model or element ID. */
export const State = Schema.Struct({
  /** Each open model with its latest traits, stored as the event that opens it. */
  models: Schema.HashMap(Schema.String, WidgetEvent.cases.ModelOpened),
  /** The latest value of each UI element that has changed. */
  values: Schema.HashMap(Schema.String, WidgetEvent.cases.ElementValueChanged),
  /** Every message sent to each UI element, in order. */
  messages: Schema.HashMap(
    Schema.String,
    Schema.Array(WidgetEvent.cases.ElementMessage),
  ),
});
export type State = typeof State.Type;
/** A state with no widgets. */
export const empty: State = {
  models: HashMap.empty(),
  values: HashMap.empty(),
  messages: HashMap.empty(),
};

// marimo names each UI element `<cell ID>-<number>`.
const cellOf = (elementId: string) =>
  elementId.slice(0, elementId.lastIndexOf("-"));

/** Returns the state after `event`. Events that are not replayed leave it unchanged. */
export function apply(state: State, event: WidgetEvent): State {
  switch (event._tag) {
    case "ModelOpened":
      return {
        ...state,
        models: HashMap.set(state.models, event.modelId, event),
      };
    case "ModelClosed":
      return { ...state, models: HashMap.remove(state.models, event.modelId) };
    case "ModelUpdated": {
      const previous = HashMap.get(state.models, event.modelId);
      if (Option.isNone(previous)) {
        return state;
      }

      const model = previous.value;
      // A changed root trait replaces every binary buffer nested under it.
      const buffers = new Map<
        string,
        { path: readonly (string | number)[]; buffer: string }
      >();
      for (const [i, path] of model.bufferPaths.entries()) {
        if (
          !Object.hasOwn(event.state, path[0]) &&
          !event.bufferPaths.some((changed) => changed[0] === path[0])
        ) {
          buffers.set(JSON.stringify(path), {
            path,
            buffer: model.buffers[i],
          });
        }
      }

      for (const [i, path] of event.bufferPaths.entries()) {
        buffers.set(JSON.stringify(path), { path, buffer: event.buffers[i] });
      }

      const entries = Array.from(buffers.values());
      return {
        ...state,
        models: HashMap.set(state.models, event.modelId, {
          ...model,
          state: { ...model.state, ...event.state },
          bufferPaths: entries.map(({ path }) => path),
          buffers: entries.map(({ buffer }) => buffer),
          module: event.module ?? model.module,
        }),
      };
    }
    case "ElementValueChanged":
      return {
        ...state,
        values: HashMap.set(state.values, event.elementId, event),
      };
    case "ElementMessage": {
      const id = event.elementId;
      const messages = HashMap.get(state.messages, id);
      return {
        ...state,
        messages: HashMap.set(state.messages, id, [
          ...Option.getOrElse(messages, () => []),
          event,
        ]),
      };
    }
    case "ElementsRemoved": {
      const keep = (_: unknown, id: string) => cellOf(id) !== event.cellId;
      return {
        ...state,
        values: HashMap.filter(state.values, keep),
        messages: HashMap.filter(state.messages, keep),
      };
    }
    case "ModelMessage":
    case "FunctionResult":
      break;
  }
  return state;
}

/** Lists the events that rebuild `state` in a new editor, with models first so their views exist. */
export function* snapshot(state: State): Generator<WidgetEvent> {
  yield* HashMap.values(state.models);
  yield* HashMap.values(state.values);
  for (const messages of HashMap.values(state.messages)) {
    yield* messages;
  }
}

/** Lists the events that remove every widget in `state` from open editors. */
export function* clear(state: State): Generator<WidgetEvent> {
  for (const modelId of HashMap.keys(state.models)) {
    yield { _tag: "ModelClosed", modelId };
  }

  const cells = new Set<string>();
  for (const entries of [state.values, state.messages]) {
    for (const [id] of entries) {
      cells.add(cellOf(id));
    }
  }

  for (const cellId of cells) {
    yield { _tag: "ElementsRemoved", cellId };
  }
}
