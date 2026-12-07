import { Context, Layer } from "effect";

export interface Interface {
  readonly LanguageId: {
    readonly Python: "mo-python" | "python";
    readonly Sql: "sql";
    readonly Markdown: "markdown";
  };
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/Constants",
) {}

/**
 * Cells are plain `python` until the managed language servers return. They
 * claimed `mo-python` so that other Python servers would not answer twice;
 * without them, `python` lets the user's own Python extension answer.
 */
export const layer = Layer.succeed(
  Service,
  Service.of({
    LanguageId: { Python: "python", Sql: "sql", Markdown: "markdown" },
  }),
);

export const defaultLayer = layer;
