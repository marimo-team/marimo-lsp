/**
 * Defines the notebook data and operations shared by TypeScript and Rust.
 * @module
 *
 * After changing a schema, run `just codegen`. Implement new operations
 * on `Library` in rust/src/lib.rs. The generator owns the `RpcHandler` trait.
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/** Identifies a cell across edits and moves within one notebook. */
const CellId = Schema.NonEmptyString.annotate({ identifier: "CellId" });

const CellConfig = Schema.Struct({
  column: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  disabled: Schema.optionalKey(Schema.Boolean),
  hide_code: Schema.optionalKey(Schema.Boolean),
  expand_output: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CellConfig" });

const Setup = Schema.Struct({
  code: Schema.String,
  hide_code: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "Setup" });

const NotebookCell = Schema.Struct({
  /** Python source without the cell function wrapper. */
  code: Schema.String,
  /** The wrapper name, `_` for anonymous cells, or `*name` for reusable definitions. */
  name: Schema.optionalKey(Schema.String),
  config: Schema.optionalKey(CellConfig),
}).annotate({ identifier: "NotebookCell" });

/** Describes the contents of a marimo notebook on disk. */
export const Notebook = Schema.Struct({
  /** The module-level `with app.setup` block. A cell named `setup` stays in `cells`. */
  setup: Schema.optionalKey(Setup),
  /** Cells in file order, without editor IDs. */
  cells: Schema.Array(NotebookCell),
  /** Non-default options passed to `marimo.App`, using Python keyword names. */
  app_config: Schema.Record(Schema.String, Schema.Json),
  /** Comments and standalone string literals before `import marimo`, or `null` if absent. */
  header: Schema.NullOr(Schema.String),
}).annotate({ identifier: "Notebook" });
export type Notebook = typeof Notebook.Type;

const AnalysisCell = Schema.Struct({
  id: CellId,
  code: Schema.String,
}).annotate({ identifier: "AnalysisCell" });

/** Source and a stable, caller-assigned ID for one cell or the setup block. */
export type AnalysisCell = typeof AnalysisCell.Type;

const AnalysisInput = Schema.Struct({
  setup: Schema.optionalKey(AnalysisCell),
  cells: Schema.Array(AnalysisCell),
});

/** A complete notebook snapshot with distinct IDs across setup and cells. */
export type AnalysisInput = typeof AnalysisInput.Type;

const AnalysisRequest = Schema.Struct({
  /** Identifies the analyzer until `ReleaseAnalysis` removes its cache. */
  key: Schema.String,
  ...AnalysisInput.fields,
}).annotate({ identifier: "AnalysisRequest" });

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Position = Schema.Struct({
  line: Offset,
  character: Offset,
}).annotate({ identifier: "Position" });

/** A half-open source range, using zero-based lines and UTF-16 offsets. */
const Range = Schema.Struct({
  start: Position,
  end: Position,
}).annotate({ identifier: "Range" });

const RelatedLocation = Schema.Struct({
  cell_id: CellId,
  range: Schema.NullOr(Range),
  message: Schema.String,
}).annotate({ identifier: "RelatedLocation" });

const CellDiagnostic = Schema.Struct({
  source: Schema.String,
  kind: Schema.String,
  severity: Schema.Literals(["error", "warning", "information", "hint"]),
  message: Schema.String,
  /** A range within the cell, or `null` when the diagnostic applies to the whole cell. */
  range: Schema.NullOr(Range),
  /** Cells involved in a cycle or a duplicate definition. */
  related: Schema.Array(RelatedLocation),
}).annotate({ identifier: "CellDiagnostic" });

const CellAnalysis = Schema.Struct({
  /** Names this cell defines for use in other cells. */
  defs: Schema.Array(Schema.String),
  /** Names this cell reads from other cells. */
  refs: Schema.Array(Schema.String),
  /** IDs of the cells this cell depends on directly. */
  parents: Schema.Array(CellId),
  diagnostics: Schema.Array(CellDiagnostic),
  /** Occurrences of cell-local names such as `_data`, in source order. */
  local_name_ranges: Schema.Array(Range),
}).annotate({ identifier: "CellAnalysis" });

const Analysis = Schema.Record(CellId, CellAnalysis);

/** Results for one update, including the setup block under its own ID. */
export type Analysis = typeof Analysis.Type;

const SourceIssue = { range: Range, detail: Schema.String };

/**
 * Describes why a Python source file could not be read as a notebook.
 *
 * Match `reason._tag` to recover. When present, `reason.range` points into
 * the original source using zero-based lines and UTF-16 columns.
 */
export class DecodeError extends Schema.TaggedError<DecodeError, { readonly brand: unique symbol }>(
  "DecodeError",
)("MarimoTools.DecodeError", {
  reason: Schema.TaggedUnion({
    InvalidHeader: SourceIssue,
    MissingApp: {},
    InvalidApp: SourceIssue,
    UnsupportedStatement: { range: Range },
    InvalidCell: SourceIssue,
  }).annotate({ identifier: "DecodeReason" }),
}) {
  override get message(): string {
    switch (this.reason._tag) {
      case "MissingApp":
        return "`marimo.App` definition expected.";
      case "UnsupportedStatement":
        return "Unsupported marimo notebook statement";
      default:
        return this.reason.detail;
    }
  }
}

/**
 * Describes why a notebook could not be written as Python source.
 *
 * `InvalidHeader` points into the supplied header. `AmbiguousSetup` means
 * marimo would reopen an unfinished first cell named `setup` as a setup block.
 */
export class EncodeError extends Schema.TaggedError<EncodeError, { readonly brand: unique symbol }>(
  "EncodeError",
)("MarimoTools.EncodeError", {
  reason: Schema.TaggedUnion({
    InvalidHeader: SourceIssue,
    UnsupportedAppOption: { name: Schema.String },
    AmbiguousSetup: {},
    InvalidGeneratedSource: { detail: Schema.String },
  }).annotate({ identifier: "EncodeReason" }),
}) {
  override get message(): string {
    switch (this.reason._tag) {
      case "UnsupportedAppOption":
        return `Unsupported app option "${this.reason.name}"`;
      case "AmbiguousSetup":
        return "Fix the syntax or rename the first cell to avoid saving it as setup.";
      default:
        return this.reason.detail;
    }
  }
}

/** Reports the cell ID that appeared twice in an update. */
export class DuplicateCellId extends Schema.TaggedError<
  DuplicateCellId,
  { readonly brand: unique symbol }
>("DuplicateCellId")("MarimoTools.DuplicateCellId", { id: CellId }) {
  override get message(): string {
    return `Duplicate cell ID "${this.id}"`;
  }
}

/**
 * Defines the requests, responses, and errors for the notebook service.
 *
 * Run `just codegen` after changing a schema to update the Rust bindings.
 */
export const Rpcs = RpcGroup.make(
  Rpc.make("Decode", {
    payload: Schema.String,
    success: Notebook,
    error: DecodeError,
  }),
  Rpc.make("Encode", {
    payload: Schema.Struct({
      notebook: Notebook,
      generated_with: Schema.String,
    }).annotate({ identifier: "EncodeRequest" }),
    success: Schema.String,
    error: EncodeError,
  }),
  Rpc.make("Analyze", {
    payload: AnalysisRequest,
    success: Analysis,
    error: DuplicateCellId,
  }),
  Rpc.make("ReleaseAnalysis", {
    payload: Schema.String,
    success: Schema.Null,
  }),
);
