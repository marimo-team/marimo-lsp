/**
 * Defines the notebook data and operations shared by TypeScript and Rust.
 * @module
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/** Identifies a cell across edits and moves within one notebook. */
export const CellId = Schema.String.check(Schema.isMinCodePoints(1))
  .pipe(Schema.brand("CellId"))
  .annotate({ identifier: "CellId" });
export type CellId = typeof CellId.Type;

const CellConfig = Schema.Struct({
  column: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  disabled: Schema.optionalKey(Schema.Boolean),
  hide_code: Schema.optionalKey(Schema.Boolean),
  expand_output: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CellConfig" });

const NotebookCell = Schema.Struct({
  /** Python source without the cell function wrapper. */
  code: Schema.String,
  /** Use `_` for an anonymous cell and `setup` for the setup block. */
  name: Schema.optionalKey(Schema.String),
  config: Schema.optionalKey(CellConfig),
}).annotate({ identifier: "NotebookCell" });

/** Describes the contents of a marimo notebook on disk. */
export const Notebook = Schema.Struct({
  /** Cells in file order, without editor IDs. */
  cells: Schema.Array(NotebookCell),
  /** Options that override the defaults for `marimo.App`. */
  app_config: Schema.Record(Schema.String, Schema.Json),
  /** Leading source such as script metadata or a module docstring, or `null` if absent. */
  header: Schema.NullOr(Schema.String),
}).annotate({ identifier: "Notebook" });
export type Notebook = typeof Notebook.Type;

/** An editor cell with a unique, stable ID supplied by the caller. */
const AnalysisCell = Schema.Struct({
  id: CellId,
  ...NotebookCell.fields,
}).annotate({ identifier: "AnalysisCell" });
export type AnalysisCell = typeof AnalysisCell.Type;

const AnalysisRequest = Schema.Struct({
  /** Identifies the analyzer until `ReleaseAnalysis` removes its cache. */
  key: Schema.String,
  cells: Schema.Array(AnalysisCell),
}).annotate({ identifier: "AnalysisRequest" });

const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Position = Schema.Struct({
  line: Offset,
  character: Offset,
}).annotate({ identifier: "Position" });

/** A half-open range within a cell, using zero-based lines and UTF-16 offsets. */
const Range = Schema.Struct({
  start: Position,
  end: Position,
}).annotate({ identifier: "Range" });

const Related = Schema.Struct({
  cell_id: CellId,
  range: Schema.NullOr(Range),
  message: Schema.String,
}).annotate({ identifier: "Related" });

const CellDiagnostic = Schema.Struct({
  source: Schema.String,
  kind: Schema.String,
  severity: Schema.Literals(["error", "warning", "information", "hint"]),
  message: Schema.String,
  /** A location in the cell, or `null` for a diagnostic without a specific location. */
  range: Schema.NullOr(Range),
  related: Schema.Array(Related),
}).annotate({ identifier: "CellDiagnostic" });

const CellAnalysis = Schema.Struct({
  /** Names defined by this cell. */
  defs: Schema.Array(Schema.String),
  /** Names this cell reads from other cells. */
  refs: Schema.Array(Schema.String),
  /** IDs of the cells this cell depends on directly. */
  parents: Schema.Array(CellId),
  diagnostics: Schema.Array(CellDiagnostic),
  /** Occurrences of cell-local names in source order. */
  local_name_ranges: Schema.Array(Range),
}).annotate({ identifier: "CellAnalysis" });

const Analysis = Schema.Record(CellId, CellAnalysis);

/** Maps each cell ID to its dependencies, diagnostics, and name ranges for one update. */
export type Analysis = typeof Analysis.Type;

/** Indicates that the source could not be parsed or the notebook could not be written. */
export class CodecError extends Schema.TaggedError<CodecError, { readonly brand: unique symbol }>(
  "CodecError",
)("MarimoTools.CodecError", {
  message: Schema.String,
}) {}

/**
 * Defines the requests, responses, and errors for the notebook service.
 *
 * Run `just codegen` after changing a schema to update the Rust bindings.
 */
export const Rpcs = RpcGroup.make(
  Rpc.make("Decode", {
    payload: Schema.String,
    success: Notebook,
    error: CodecError,
  }),
  Rpc.make("Encode", {
    payload: Notebook,
    success: Schema.String,
    error: CodecError,
  }),
  Rpc.make("Analyze", {
    payload: AnalysisRequest,
    success: Analysis,
  }),
  Rpc.make("ReleaseAnalysis", {
    payload: Schema.String,
    success: Schema.Null,
  }),
);
