// AUTO-GENERATED FILE — DO NOT EDIT.
//
// Generated from `src/marimo_lsp/protocol.py`, `src/marimo_lsp/models.py`,
// and the command registry (`COMMANDS` in `src/marimo_lsp/api.py`)
// by `scripts.codegen`.
// Regenerate with `just codegen`.
import type { components as MarimoApi } from "@marimo-team/openapi/src/api";
import { Effect, Schema } from "effect";

import { ownedStruct } from "./ownedStruct.ts";

type MarimoNotification = MarimoApi["schemas"]["KnownUnions"]["notification"];
const MarimoNotification = Schema.declare<MarimoNotification>(
  (value): value is MarimoNotification =>
    typeof value === "object" &&
    value !== null &&
    "op" in value &&
    typeof value.op === "string",
);

type CellOperationNotification = Extract<MarimoNotification, { op: "cell-op" }>;
const CellOperationNotification = Schema.declare<CellOperationNotification>(
  (value): value is CellOperationNotification =>
    Schema.is(MarimoNotification)(value) && value.op === "cell-op",
);

type VariablesNotification = Extract<MarimoNotification, { op: "variables" }>;
const VariablesNotification = Schema.declare<VariablesNotification>(
  (value): value is VariablesNotification =>
    Schema.is(MarimoNotification)(value) && value.op === "variables",
);

// The id is an opaque token minted by the server; only equality matters.
// Validating its shape here would turn a harmless server-side format
// change into silently dropped notifications.
export const KernelSessionIdFromString = Schema.String.pipe(
  Schema.brand("KernelSessionId"),
);
export type KernelSessionId = typeof KernelSessionIdFromString.Type;

export const NotebookIdFromString = Schema.String.pipe(
  Schema.brand("NotebookId"),
);
export type NotebookId = typeof NotebookIdFromString.Type;

export const NotebookUriFromString = Schema.String.pipe(
  Schema.brand("NotebookUri"),
);
export type NotebookUri = typeof NotebookUriFromString.Type;

export const CellIdFromString = Schema.String.pipe(Schema.brand("CellId"));
export type CellId = typeof CellIdFromString.Type;

/**
 * One cell and the exact source to execute for it.
 */
export const CellExecution = ownedStruct({
  cellId: CellIdFromString,
  code: Schema.String,
}).annotate({ identifier: "CellExecution" });
export type CellExecution = typeof CellExecution.Type;

/**
 * Execute a batch of notebook cells, starting its kernel if necessary.
 */
export const Execute = ownedStruct({
  kind: Schema.Literal("execute"),
  notebookUri: NotebookUriFromString,
  executable: Schema.String,
  workingDirectory: Schema.String,
  cells: Schema.Array(CellExecution),
}).annotate({ identifier: "Execute" });
export type Execute = typeof Execute.Type;

/**
 * Update one or more UI element values in an exact kernel.
 */
export const UpdateUiElement = ownedStruct({
  kind: Schema.Literal("update-ui-element"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  objectIds: Schema.Array(Schema.String),
  values: Schema.Array(Schema.Unknown),
  request: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(
          Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
        ),
      ),
    ),
  ),
  token: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "UpdateUiElement" });
export type UpdateUiElement = typeof UpdateUiElement.Type;

/**
 * State update sent to one widget model.
 */
export const ModelUpdateMessage = ownedStruct({
  method: Schema.Literal("update"),
  state: Schema.Record(Schema.String, Schema.Unknown),
  bufferPaths: Schema.Array(
    Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  ),
}).annotate({ identifier: "ModelUpdateMessage" });
export type ModelUpdateMessage = typeof ModelUpdateMessage.Type;

/**
 * Custom message sent to one widget model.
 */
export const ModelCustomMessage = ownedStruct({
  method: Schema.Literal("custom"),
  content: Schema.Unknown,
}).annotate({ identifier: "ModelCustomMessage" });
export type ModelCustomMessage = typeof ModelCustomMessage.Type;

/**
 * Base64-encoded bytes on the msgspec JSON wire.
 *
 * Matches the compile-time `TypedString<"Base64String">` brand emitted
 * by `@marimo-team/openapi`. Decode with `Schema.Uint8ArrayFromBase64`
 * where actual bytes are needed.
 */
export const Base64String = Schema.String.pipe(Schema.brand("Base64String"));
export type Base64String = typeof Base64String.Type;

/**
 * Update state for one widget model in an exact kernel.
 */
export const SetModelValue = ownedStruct({
  kind: Schema.Literal("set-model-value"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  modelId: Schema.String,
  message: Schema.Union([ModelUpdateMessage, ModelCustomMessage]),
  buffers: Schema.Array(Base64String),
  token: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "SetModelValue" });
export type SetModelValue = typeof SetModelValue.Type;

/**
 * Invoke a registered function in an exact kernel.
 */
export const InvokeFunction = ownedStruct({
  kind: Schema.Literal("invoke-function"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  functionCallId: Schema.String,
  namespace: Schema.String,
  functionName: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
}).annotate({ identifier: "InvokeFunction" });
export type InvokeFunction = typeof InvokeFunction.Type;

/**
 * Interrupt an exact kernel or cancel a pending scratch execution.
 */
export const Interrupt = ownedStruct({
  kind: Schema.Literal("interrupt"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: Schema.NullOr(KernelSessionIdFromString).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(KernelSessionIdFromString)),
      ),
    ),
  ),
  runId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "Interrupt" });
export type Interrupt = typeof Interrupt.Type;

/**
 * Remove one cell from the exact live kernel that owns it.
 */
export const DeleteCell = ownedStruct({
  kind: Schema.Literal("delete-cell"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  cellId: CellIdFromString,
}).annotate({ identifier: "DeleteCell" });
export type DeleteCell = typeof DeleteCell.Type;

/**
 * List immediate child schemas at a database path.
 */
export const ListSqlSchemas = ownedStruct({
  kind: Schema.Literal("list-sql-schemas"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  requestId: Schema.String,
  engine: Schema.String,
  database: Schema.String,
  schemaPath: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "ListSqlSchemas" });
export type ListSqlSchemas = typeof ListSqlSchemas.Type;

/**
 * List tables in one database schema.
 */
export const ListSqlTables = ownedStruct({
  kind: Schema.Literal("list-sql-tables"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  requestId: Schema.String,
  engine: Schema.String,
  database: Schema.String,
  schema: Schema.String,
  schemaPath: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "ListSqlTables" });
export type ListSqlTables = typeof ListSqlTables.Type;

/**
 * Respond to a stdin prompt in an exact kernel.
 */
export const SendStdin = ownedStruct({
  kind: Schema.Literal("send-stdin"),
  notebookUri: NotebookUriFromString,
  kernelSessionId: KernelSessionIdFromString,
  text: Schema.String,
  inputId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "SendStdin" });
export type SendStdin = typeof SendStdin.Type;

/**
 * Close the live session for one notebook.
 */
export const CloseSession = ownedStruct({
  kind: Schema.Literal("close-session"),
  notebookUri: NotebookUriFromString,
}).annotate({ identifier: "CloseSession" });
export type CloseSession = typeof CloseSession.Type;

/**
 * Restart or restore the live session for one notebook.
 */
export const RestartSession = ownedStruct({
  kind: Schema.Literal("restart-session"),
  notebookUri: NotebookUriFromString,
  executable: Schema.String,
  workingDirectory: Schema.String,
  createIfMissing: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "RestartSession" });
export type RestartSession = typeof RestartSession.Type;

/**
 * Move a live session after its notebook is renamed.
 */
export const MoveSession = ownedStruct({
  kind: Schema.Literal("move-session"),
  notebookUri: NotebookUriFromString,
  newNotebookUri: NotebookUriFromString,
}).annotate({ identifier: "MoveSession" });
export type MoveSession = typeof MoveSession.Type;

/**
 * List all live sessions owned by the language server.
 */
export const ListSessions = ownedStruct({
  kind: Schema.Literal("list-sessions"),
}).annotate({ identifier: "ListSessions" });
export type ListSessions = typeof ListSessions.Type;

/**
 * Close every live session owned by the language server.
 */
export const ShutdownAllSessions = ownedStruct({
  kind: Schema.Literal("shutdown-all-sessions"),
}).annotate({ identifier: "ShutdownAllSessions" });
export type ShutdownAllSessions = typeof ShutdownAllSessions.Type;

/**
 * Execute transient code against a notebook kernel.
 */
export const ExecuteScratchpad = ownedStruct({
  kind: Schema.Literal("execute-scratchpad"),
  notebookUri: NotebookUriFromString,
  executable: Schema.String,
  workingDirectory: Schema.String,
  code: Schema.String,
  runId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "ExecuteScratchpad" });
export type ExecuteScratchpad = typeof ExecuteScratchpad.Type;

/**
 * A concrete environment identified by its Python executable.
 */
export const VenvSource = ownedStruct({
  kind: Schema.Literal("venv"),
  executable: Schema.String,
}).annotate({ identifier: "VenvSource" });
export type VenvSource = typeof VenvSource.Type;

/**
 * A PEP 723 environment resolved from the notebook script.
 */
export const ScriptSource = ownedStruct({
  kind: Schema.Literal("script"),
}).annotate({ identifier: "ScriptSource" });
export type ScriptSource = typeof ScriptSource.Type;

/**
 * List packages installed in a notebook environment.
 */
export const ListPackages = ownedStruct({
  kind: Schema.Literal("list-packages"),
  notebookUri: NotebookUriFromString,
  source: Schema.Union([VenvSource, ScriptSource]),
}).annotate({ identifier: "ListPackages" });
export type ListPackages = typeof ListPackages.Type;

/**
 * Read the dependency tree for a notebook environment.
 */
export const GetDependencyTree = ownedStruct({
  kind: Schema.Literal("get-dependency-tree"),
  notebookUri: NotebookUriFromString,
  source: Schema.Union([VenvSource, ScriptSource]),
}).annotate({ identifier: "GetDependencyTree" });
export type GetDependencyTree = typeof GetDependencyTree.Type;

/**
 * Opaque-compatible metadata stored with a notebook document.
 */
export const NotebookMetadata = Schema.Struct({
  marimo_version: Schema.optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "NotebookMetadata" });
export type NotebookMetadata = typeof NotebookMetadata.Type;

/**
 * Persisted marimo configuration for one notebook cell.
 */
export const NotebookCellConfig = Schema.Struct({
  column: Schema.optional(Schema.NullOr(Schema.Int)),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  expand_output: Schema.optional(Schema.NullOr(Schema.Boolean)),
  hide_code: Schema.optional(Schema.NullOr(Schema.Boolean)),
}).annotate({ identifier: "NotebookCellConfig" });
export type NotebookCellConfig = typeof NotebookCellConfig.Type;

/**
 * One code cell in an owned notebook document.
 */
export const NotebookCell = Schema.Struct({
  code: Schema.NullOr(Schema.String),
  code_hash: Schema.NullOr(Schema.String),
  config: NotebookCellConfig,
  id: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
}).annotate({ identifier: "NotebookCell" });
export type NotebookCell = typeof NotebookCell.Type;

/**
 * Source-level app options managed by the extension.
 */
export const ManagedAppOptions = ownedStruct({
  autoDownload: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "ManagedAppOptions" });
export type ManagedAppOptions = typeof ManagedAppOptions.Type;

/**
 * Managed app options plus an opaque lossless passthrough bag.
 */
export const AppOptions = ownedStruct({
  managed: ManagedAppOptions.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(ManagedAppOptions),
      ),
    ),
  ),
  passthrough: Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.Unknown),
        ),
      ),
    ),
  ),
}).annotate({ identifier: "AppOptions" });
export type AppOptions = typeof AppOptions.Type;

/**
 * Owned notebook data plus source-level application metadata.
 */
export const NotebookDocument = ownedStruct({
  version: Schema.Literal("1"),
  metadata: NotebookMetadata,
  cells: Schema.Array(NotebookCell),
  appOptions: AppOptions.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(AppOptions),
      ),
    ),
  ),
  header: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "NotebookDocument" });
export type NotebookDocument = typeof NotebookDocument.Type;

/**
 * Print an owned notebook document as native marimo Python source.
 */
export const PrintNotebook = ownedStruct({
  kind: Schema.Literal("print-notebook"),
  document: NotebookDocument,
}).annotate({ identifier: "PrintNotebook" });
export type PrintNotebook = typeof PrintNotebook.Type;

/**
 * Parse native marimo Python source into an owned notebook document.
 */
export const ParseNotebook = ownedStruct({
  kind: Schema.Literal("parse-notebook"),
  source: Schema.String,
}).annotate({ identifier: "ParseNotebook" });
export type ParseNotebook = typeof ParseNotebook.Type;

/**
 * Read configuration for one notebook.
 */
export const GetConfiguration = ownedStruct({
  kind: Schema.Literal("get-configuration"),
  notebookUri: NotebookUriFromString,
}).annotate({ identifier: "GetConfiguration" });
export type GetConfiguration = typeof GetConfiguration.Type;

/**
 * Merge a configuration patch for one notebook.
 */
export const UpdateConfiguration = ownedStruct({
  kind: Schema.Literal("update-configuration"),
  notebookUri: NotebookUriFromString,
  config: Schema.Record(Schema.String, Schema.Unknown),
}).annotate({ identifier: "UpdateConfiguration" });
export type UpdateConfiguration = typeof UpdateConfiguration.Type;

/**
 * Set the display theme for live sessions.
 */
export const SetDisplayTheme = ownedStruct({
  kind: Schema.Literal("set-display-theme"),
  theme: Schema.Literals(["dark", "light"]),
}).annotate({ identifier: "SetDisplayTheme" });
export type SetDisplayTheme = typeof SetDisplayTheme.Type;

/**
 * Read outputs without starting a notebook kernel.
 */
export const ReadNotebookOutputs = ownedStruct({
  kind: Schema.Literal("read-notebook-outputs"),
  notebookUri: NotebookUriFromString,
  sessionCachePath: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "ReadNotebookOutputs" });
export type ReadNotebookOutputs = typeof ReadNotebookOutputs.Type;

/**
 * Export one notebook as HTML.
 */
export const ExportHtml = ownedStruct({
  kind: Schema.Literal("export-html"),
  notebookUri: NotebookUriFromString,
  download: Schema.Boolean,
  files: Schema.Array(Schema.String),
  includeCode: Schema.Boolean,
  assetUrl: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "ExportHtml" });
export type ExportHtml = typeof ExportHtml.Type;

/**
 * Export one notebook as ipynb JSON.
 */
export const ExportIpynb = ownedStruct({
  kind: Schema.Literal("export-ipynb"),
  notebookUri: NotebookUriFromString,
}).annotate({ identifier: "ExportIpynb" });
export type ExportIpynb = typeof ExportIpynb.Type;

/**
 * Export one notebook as Markdown.
 */
export const ExportMarkdown = ownedStruct({
  kind: Schema.Literal("export-markdown"),
  notebookUri: NotebookUriFromString,
}).annotate({ identifier: "ExportMarkdown" });
export type ExportMarkdown = typeof ExportMarkdown.Type;

export const Command = Schema.Union([
  Execute,
  UpdateUiElement,
  SetModelValue,
  InvokeFunction,
  Interrupt,
  DeleteCell,
  ListSqlSchemas,
  ListSqlTables,
  SendStdin,
  CloseSession,
  RestartSession,
  MoveSession,
  ListSessions,
  ShutdownAllSessions,
  ExecuteScratchpad,
  ListPackages,
  GetDependencyTree,
  PrintNotebook,
  ParseNotebook,
  GetConfiguration,
  UpdateConfiguration,
  SetDisplayTheme,
  ReadNotebookOutputs,
  ExportHtml,
  ExportIpynb,
  ExportMarkdown,
]).annotate({ identifier: "Command" });
export type Command = typeof Command.Type;

/**
 * A notification emitted by one exact live kernel.
 */
export const KernelNotification = Schema.Struct({
  notebookUri: NotebookIdFromString,
  sessionId: KernelSessionIdFromString,
  notification: MarimoNotification,
}).annotate({ identifier: "KernelNotification" });
export type KernelNotification = typeof KernelNotification.Type;

/**
 * Analysis derived from a notebook document without a live kernel.
 */
export const DocumentAnalysis = Schema.Struct({
  notebookUri: NotebookIdFromString,
  analysis: VariablesNotification,
}).annotate({ identifier: "DocumentAnalysis" });
export type DocumentAnalysis = typeof DocumentAnalysis.Type;

/**
 * Projection state for displaying a Python markdown cell.
 */
export const MarkdownCellProjection = ownedStruct({
  quotePrefix: Schema.Literals(["", "f", "fr", "r", "rf"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "r"),
        Schema.decodeUnknownEffect(Schema.Literals(["", "f", "fr", "r", "rf"])),
      ),
    ),
  ),
}).annotate({ identifier: "MarkdownCellProjection" });
export type MarkdownCellProjection = typeof MarkdownCellProjection.Type;

/**
 * Projection state for displaying a Python SQL cell.
 */
export const SqlCellProjection = ownedStruct({
  dataframeName: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "_df"),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
  quotePrefix: Schema.Literals(["", "f", "fr", "r", "rf"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "f"),
        Schema.decodeUnknownEffect(Schema.Literals(["", "f", "fr", "r", "rf"])),
      ),
    ),
  ),
  commentLines: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
  showOutput: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  engine: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "__marimo_duckdb"),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
}).annotate({ identifier: "SqlCellProjection" });
export type SqlCellProjection = typeof SqlCellProjection.Type;

/**
 * Retained source projections for reversible cell-language changes.
 *
 * Both projections may coexist. The cell's current language selects which
 * projection is active; retaining the other restores its settings if the
 * user switches the cell back later.
 */
export const CellSourceProjections = ownedStruct({
  markdown: Schema.NullOr(MarkdownCellProjection).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(MarkdownCellProjection)),
      ),
    ),
  ),
  sql: Schema.NullOr(SqlCellProjection).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(SqlCellProjection)),
      ),
    ),
  ),
}).annotate({ identifier: "CellSourceProjections" });
export type CellSourceProjections = typeof CellSourceProjections.Type;

/**
 * Persisted marimo cell metadata used to serialize Python source.
 */
export const MarimoCellMetadata = ownedStruct({
  name: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "_"),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
  options: NotebookCellConfig.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(NotebookCellConfig),
      ),
    ),
  ),
  sourceProjections: CellSourceProjections.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(CellSourceProjections),
      ),
    ),
  ),
}).annotate({ identifier: "MarimoCellMetadata" });
export type MarimoCellMetadata = typeof MarimoCellMetadata.Type;

/**
 * Transient per-open cell metadata shared with the LSP server.
 */
export const MarimoCellRuntimeMetadata = ownedStruct({
  stableId: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  state: Schema.NullOr(
    Schema.Literals(["idle", "queued", "running", "stale"]),
  ).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(
          Schema.NullOr(
            Schema.Literals(["idle", "queued", "running", "stale"]),
          ),
        ),
      ),
    ),
  ),
}).annotate({ identifier: "MarimoCellRuntimeMetadata" });
export type MarimoCellRuntimeMetadata = typeof MarimoCellRuntimeMetadata.Type;

/**
 * Namespaced metadata synchronized on an LSP notebook cell.
 */
export const CellMetadata = Schema.StructWithRest(
  Schema.Struct({
    marimo: MarimoCellMetadata.pipe(
      Schema.withDecodingDefaultType(
        Effect.flatMap(
          Effect.sync(() => ({})),
          Schema.decodeUnknownEffect(MarimoCellMetadata),
        ),
      ),
    ),
    marimoRuntime: MarimoCellRuntimeMetadata.pipe(
      Schema.withDecodingDefaultType(
        Effect.flatMap(
          Effect.sync(() => ({})),
          Schema.decodeUnknownEffect(MarimoCellRuntimeMetadata),
        ),
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
).annotate({ identifier: "CellMetadata" });
export type CellMetadata = typeof CellMetadata.Type;

/**
 * Persisted marimo-owned metadata on an LSP notebook document.
 */
export const MarimoNotebookMetadata = ownedStruct({
  appOptions: AppOptions.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(AppOptions),
      ),
    ),
  ),
  header: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  notebookMetadata: NotebookMetadata.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(NotebookMetadata),
      ),
    ),
  ),
}).annotate({ identifier: "MarimoNotebookMetadata" });
export type MarimoNotebookMetadata = typeof MarimoNotebookMetadata.Type;

/**
 * Canonical metadata envelope on an LSP notebook document.
 */
export const NotebookDocumentMetadata = Schema.StructWithRest(
  Schema.Struct({
    marimo: MarimoNotebookMetadata,
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
).annotate({ identifier: "NotebookDocumentMetadata" });
export type NotebookDocumentMetadata = typeof NotebookDocumentMetadata.Type;

/**
 * A successfully parsed native marimo notebook.
 */
export const ParseNotebookSuccess = ownedStruct({
  kind: Schema.Literal("success"),
  document: NotebookDocument,
}).annotate({ identifier: "ParseNotebookSuccess" });
export type ParseNotebookSuccess = typeof ParseNotebookSuccess.Type;

/**
 * Python syntax prevented the source from being inspected.
 */
export const ParseNotebookInvalidSyntax = ownedStruct({
  kind: Schema.Literal("invalid-syntax"),
  line: Schema.NullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.Int)),
      ),
    ),
  ),
  column: Schema.NullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.Int)),
      ),
    ),
  ),
}).annotate({ identifier: "ParseNotebookInvalidSyntax" });
export type ParseNotebookInvalidSyntax = typeof ParseNotebookInvalidSyntax.Type;

/**
 * Valid Python source that can be converted to a marimo notebook.
 */
export const ParseNotebookConvertible = ownedStruct({
  kind: Schema.Literal("convertible"),
}).annotate({ identifier: "ParseNotebookConvertible" });
export type ParseNotebookConvertible = typeof ParseNotebookConvertible.Type;

export const ParseNotebookResult = Schema.Union([
  ParseNotebookSuccess,
  ParseNotebookInvalidSyntax,
  ParseNotebookConvertible,
]).annotate({ identifier: "ParseNotebookResult" });
export type ParseNotebookResult = typeof ParseNotebookResult.Type;

/**
 * A request to convert a file source a marimo notebook.
 */
export const ConvertRequest = Schema.Struct({
  uri: Schema.String,
}).annotate({ identifier: "ConvertRequest" });
export type ConvertRequest = typeof ConvertRequest.Type;

/**
 * One cell projected from an authoritative live SessionView.
 */
export const LiveCellReplay = Schema.Struct({
  kind: Schema.Literal("live"),
  notification: CellOperationNotification,
  executedSource: Schema.NullOr(Schema.String),
}).annotate({ identifier: "LiveCellReplay" });
export type LiveCellReplay = typeof LiveCellReplay.Type;

/**
 * One cell restored from a compatible saved-session sidecar.
 */
export const SavedCellReplay = Schema.Struct({
  kind: Schema.Literal("saved"),
  notification: CellOperationNotification,
}).annotate({ identifier: "SavedCellReplay" });
export type SavedCellReplay = typeof SavedCellReplay.Type;

export const CellOutputReplay = Schema.Union([
  LiveCellReplay,
  SavedCellReplay,
]).annotate({ identifier: "CellOutputReplay" });
export type CellOutputReplay = typeof CellOutputReplay.Type;

/**
 * User-facing state for one live kernel session.
 */
export const SessionInfo = Schema.Struct({
  sessionId: KernelSessionIdFromString,
  notebookUri: NotebookIdFromString,
  filename: Schema.NullOr(Schema.String),
  executable: Schema.String,
  workingDirectory: Schema.String,
  startedAt: Schema.Number,
  status: Schema.Literals(["idle", "running"]),
  attached: Schema.Boolean,
}).annotate({ identifier: "SessionInfo" });
export type SessionInfo = typeof SessionInfo.Type;

/**
 * Snapshot of all live sessions owned by this language server.
 *
 * The client assigns a generation at initialization. Revisions order snapshots
 * within that server, so responses and notifications can be consumed out of order.
 */
export const ListSessionsResponse = Schema.Struct({
  generation: Schema.Int,
  revision: Schema.Int,
  sessions: Schema.Array(SessionInfo),
}).annotate({ identifier: "ListSessionsResponse" });
export type ListSessionsResponse = typeof ListSessionsResponse.Type;

export const PackageDescription = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
}).annotate({ identifier: "PackageDescription" });
export type PackageDescription = typeof PackageDescription.Type;

/**
 * Response for ``list-packages``.
 */
export const ListPackagesResponse = Schema.Struct({
  packages: Schema.Array(PackageDescription),
}).annotate({ identifier: "ListPackagesResponse" });
export type ListPackagesResponse = typeof ListPackagesResponse.Type;

export const DependencyTag = Schema.Struct({
  kind: Schema.String,
  value: Schema.String,
}).annotate({ identifier: "DependencyTag" });
export type DependencyTag = typeof DependencyTag.Type;

export interface DependencyTreeNode {
  readonly name: string;
  readonly version: string | null;
  readonly tags: ReadonlyArray<DependencyTag>;
  readonly dependencies: ReadonlyArray<DependencyTreeNode>;
}
export const DependencyTreeNode = Schema.Struct({
  name: Schema.String,
  version: Schema.NullOr(Schema.String),
  tags: Schema.Array(DependencyTag),
  dependencies: Schema.Array(
    Schema.suspend((): Schema.Codec<DependencyTreeNode> => DependencyTreeNode),
  ),
}).annotate({ identifier: "DependencyTreeNode" });

/**
 * Response for ``get-dependency-tree``.
 */
export const DependencyTreeResponse = Schema.Struct({
  tree: Schema.NullOr(DependencyTreeNode).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(DependencyTreeNode)),
      ),
    ),
  ),
}).annotate({ identifier: "DependencyTreeResponse" });
export type DependencyTreeResponse = typeof DependencyTreeResponse.Type;

/**
 * Native marimo Python source printed from an owned notebook document.
 */
export const PrintNotebookResult = ownedStruct({
  source: Schema.String,
}).annotate({ identifier: "PrintNotebookResult" });
export type PrintNotebookResult = typeof PrintNotebookResult.Type;

/**
 * Configuration for code completion.
 *
 * Settings for code completion in the marimo editor.
 */
export const CompletionConfig = Schema.Struct({
  activate_on_typing: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  signature_hint_on_typing: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  copilot: Schema.Union([
    Schema.Boolean,
    Schema.Literals(["custom", "github"]),
  ]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(
          Schema.Union([Schema.Boolean, Schema.Literals(["custom", "github"])]),
        ),
      ),
    ),
  ),
  auto_close_pairs: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  api_key: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  base_url: Schema.optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "CompletionConfig" });
export type CompletionConfig = typeof CompletionConfig.Type;

/**
 * Configuration for display.
 */
export const DisplayConfig = Schema.Struct({
  theme: Schema.Literals(["dark", "light", "system"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "light"),
        Schema.decodeUnknownEffect(
          Schema.Literals(["dark", "light", "system"]),
        ),
      ),
    ),
  ),
  code_editor_font_size: Schema.Union([Schema.Int, Schema.Number]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 14),
        Schema.decodeUnknownEffect(Schema.Union([Schema.Int, Schema.Number])),
      ),
    ),
  ),
  cell_output: Schema.Literals(["above", "below"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "below"),
        Schema.decodeUnknownEffect(Schema.Literals(["above", "below"])),
      ),
    ),
  ),
  default_width: Schema.Literals([
    "columns",
    "compact",
    "full",
    "medium",
    "normal",
  ]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "medium"),
        Schema.decodeUnknownEffect(
          Schema.Literals(["columns", "compact", "full", "medium", "normal"]),
        ),
      ),
    ),
  ),
  dataframes: Schema.Literals(["plain", "rich"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "rich"),
        Schema.decodeUnknownEffect(Schema.Literals(["plain", "rich"])),
      ),
    ),
  ),
  custom_css: Schema.optional(Schema.Array(Schema.String)),
  default_table_page_size: Schema.Int.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 10),
        Schema.decodeUnknownEffect(Schema.Int),
      ),
    ),
  ),
  default_table_max_columns: Schema.Int.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 50),
        Schema.decodeUnknownEffect(Schema.Int),
      ),
    ),
  ),
  reference_highlighting: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  code_lens: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  locale: Schema.optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "DisplayConfig" });
export type DisplayConfig = typeof DisplayConfig.Type;

/**
 * Configuration for code formatting.
 */
export const FormattingConfig = Schema.Struct({
  line_length: Schema.Int.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 79),
        Schema.decodeUnknownEffect(Schema.Int),
      ),
    ),
  ),
  infer_types: Schema.Literals(["jedi", "off"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "off"),
        Schema.decodeUnknownEffect(Schema.Literals(["jedi", "off"])),
      ),
    ),
  ),
}).annotate({ identifier: "FormattingConfig" });
export type FormattingConfig = typeof FormattingConfig.Type;

/**
 * Configuration for keymaps.
 */
export const KeymapConfig = Schema.Struct({
  preset: Schema.Literals(["default", "vim"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "default"),
        Schema.decodeUnknownEffect(Schema.Literals(["default", "vim"])),
      ),
    ),
  ),
  overrides: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String)),
      ),
    ),
  ),
  vimrc: Schema.optional(Schema.NullOr(Schema.String)),
  destructive_delete: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "KeymapConfig" });
export type KeymapConfig = typeof KeymapConfig.Type;

/**
 * Configuration for runtime.
 */
export const RuntimeConfig = Schema.Struct({
  auto_instantiate: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  auto_reload: Schema.Literals(["autorun", "lazy", "off"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "off"),
        Schema.decodeUnknownEffect(Schema.Literals(["autorun", "lazy", "off"])),
      ),
    ),
  ),
  reactive_tests: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  on_cell_change: Schema.Literals(["autorun", "lazy"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "autorun"),
        Schema.decodeUnknownEffect(Schema.Literals(["autorun", "lazy"])),
      ),
    ),
  ),
  watcher_on_save: Schema.Literals(["autorun", "lazy"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "lazy"),
        Schema.decodeUnknownEffect(Schema.Literals(["autorun", "lazy"])),
      ),
    ),
  ),
  output_max_bytes: Schema.Int.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 8000000),
        Schema.decodeUnknownEffect(Schema.Int),
      ),
    ),
  ),
  serve_cached_sessions_in_apps: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  std_stream_max_bytes: Schema.Int.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 1000000),
        Schema.decodeUnknownEffect(Schema.Int),
      ),
    ),
  ),
  pythonpath: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
  dotenv: Schema.optional(Schema.Array(Schema.String)),
  sql_default_limit: Schema.optional(Schema.NullOr(Schema.Int)),
  default_sql_output: Schema.Literals([
    "auto",
    "lazy-polars",
    "native",
    "pandas",
    "polars",
  ]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "auto"),
        Schema.decodeUnknownEffect(
          Schema.Literals([
            "auto",
            "lazy-polars",
            "native",
            "pandas",
            "polars",
          ]),
        ),
      ),
    ),
  ),
  default_auto_download: Schema.Array(
    Schema.Literals(["html", "ipynb", "markdown"]),
  ).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(
          Schema.Array(Schema.Literals(["html", "ipynb", "markdown"])),
        ),
      ),
    ),
  ),
  default_csv_encoding: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "utf-8"),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
  show_tracebacks: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  execution_type: Schema.optional(Schema.Literals(["relaxed", "strict"])),
  cache_cells: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  pin_modules: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "RuntimeConfig" });
export type RuntimeConfig = typeof RuntimeConfig.Type;

/**
 * Configuration for saving.
 */
export const SaveConfig = Schema.Struct({
  autosave: Schema.Literals(["after_delay", "off"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "after_delay"),
        Schema.decodeUnknownEffect(Schema.Literals(["after_delay", "off"])),
      ),
    ),
  ),
  autosave_delay: Schema.Int.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => 1000),
        Schema.decodeUnknownEffect(Schema.Int),
      ),
    ),
  ),
  format_on_save: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "SaveConfig" });
export type SaveConfig = typeof SaveConfig.Type;

/**
 * Configuration for the server.
 */
export const ServerConfig = Schema.Struct({
  host: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "127.0.0.1"),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
  port: Schema.NullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.Int)),
      ),
    ),
  ),
  proxy: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  base_url: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ""),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
  allow_origins: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
  headless: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  watch: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  skew_protection: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  timeout: Schema.NullOr(Schema.Number).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.Number)),
      ),
    ),
  ),
  session_ttl: Schema.optional(Schema.NullOr(Schema.Int)),
  token: Schema.optional(Schema.Boolean),
  token_password: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  token_password_file: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  include_code: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  redirect_console_to_browser: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  skip_update_check: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  session_cookie_secure: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  session_cookie_partitioned: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  session_secret: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  browser: Schema.Union([Schema.Literal("default"), Schema.String]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "default"),
        Schema.decodeUnknownEffect(
          Schema.Union([Schema.Literal("default"), Schema.String]),
        ),
      ),
    ),
  ),
  follow_symlink: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  disable_file_downloads: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  transport: Schema.optional(Schema.Literals(["sse", "websocket"])),
}).annotate({ identifier: "ServerConfig" });
export type ServerConfig = typeof ServerConfig.Type;

/**
 * Configuration options for package management.
 */
export const PackageManagementConfig = Schema.Struct({
  manager: Schema.optional(
    Schema.Literals(["pip", "pixi", "poetry", "rye", "uv"]),
  ),
}).annotate({ identifier: "PackageManagementConfig" });
export type PackageManagementConfig = typeof PackageManagementConfig.Type;

/**
 * Configuration options for an AI model.
 */
export const AiModelConfig = Schema.Struct({
  chat_model: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  edit_model: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  autocomplete_model: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  displayed_models: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
  custom_models: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "AiModelConfig" });
export type AiModelConfig = typeof AiModelConfig.Type;

/**
 * Configuration options for OpenAI or OpenAI-compatible services.
 */
export const OpenAiConfig = Schema.Struct({
  api_key: Schema.optional(Schema.String),
  base_url: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  ssl_verify: Schema.optional(Schema.Boolean),
  ca_bundle_path: Schema.optional(Schema.String),
  client_pem: Schema.optional(Schema.String),
  extra_headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  model: Schema.optional(Schema.String),
}).annotate({ identifier: "OpenAiConfig" });
export type OpenAiConfig = typeof OpenAiConfig.Type;

/**
 * Configuration options for Anthropic.
 */
export const AnthropicConfig = Schema.Struct({
  api_key: Schema.optional(Schema.String),
}).annotate({ identifier: "AnthropicConfig" });
export type AnthropicConfig = typeof AnthropicConfig.Type;

/**
 * Configuration options for Google AI.
 */
export const GoogleAiConfig = Schema.Struct({
  api_key: Schema.optional(Schema.String),
}).annotate({ identifier: "GoogleAiConfig" });
export type GoogleAiConfig = typeof GoogleAiConfig.Type;

/**
 * Configuration options for Bedrock.
 */
export const BedrockConfig = Schema.Struct({
  profile_name: Schema.optional(Schema.String),
  region_name: Schema.optional(Schema.String),
  aws_access_key_id: Schema.optional(Schema.String),
  aws_secret_access_key: Schema.optional(Schema.String),
}).annotate({ identifier: "BedrockConfig" });
export type BedrockConfig = typeof BedrockConfig.Type;

/**
 * Configuration options for GitHub Copilot.
 */
export const GitHubConfig = Schema.Struct({
  api_key: Schema.optional(Schema.String),
  base_url: Schema.optional(Schema.String),
  copilot_settings: Schema.optional(
    Schema.Record(Schema.String, Schema.Unknown),
  ),
}).annotate({ identifier: "GitHubConfig" });
export type GitHubConfig = typeof GitHubConfig.Type;

/**
 * Configuration options for AI.
 */
export const AiConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  rules: Schema.String.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ""),
        Schema.decodeUnknownEffect(Schema.String),
      ),
    ),
  ),
  max_tokens: Schema.NullOr(Schema.Int).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.Int)),
      ),
    ),
  ),
  mode: Schema.Literals(["agent", "ask", "code_mode", "manual"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "ask"),
        Schema.decodeUnknownEffect(
          Schema.Literals(["agent", "ask", "code_mode", "manual"]),
        ),
      ),
    ),
  ),
  inline_tooltip: Schema.optional(Schema.Boolean),
  allow_provider_config: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  models: Schema.optional(AiModelConfig),
  open_ai: Schema.optional(OpenAiConfig),
  anthropic: Schema.optional(AnthropicConfig),
  google: Schema.optional(GoogleAiConfig),
  bedrock: Schema.optional(BedrockConfig),
  azure: Schema.optional(OpenAiConfig),
  ollama: Schema.optional(OpenAiConfig),
  github: Schema.optional(GitHubConfig),
  openrouter: Schema.optional(OpenAiConfig),
  wandb: Schema.optional(OpenAiConfig),
  opencode_go: Schema.optional(OpenAiConfig),
  custom_providers: Schema.Record(Schema.String, OpenAiConfig).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(Schema.Record(Schema.String, OpenAiConfig)),
      ),
    ),
  ),
  open_ai_compatible: Schema.optional(OpenAiConfig),
}).annotate({ identifier: "AiConfig" });
export type AiConfig = typeof AiConfig.Type;

/**
 * Configuration options for Python Language Server.
 *
 * pylsp handles completion, hover, go-to-definition, and diagnostics.
 */
export const PythonLanguageServerConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  enable_mypy: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  enable_ruff: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  enable_flake8: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  enable_pydocstyle: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  enable_pylint: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  enable_pyflakes: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "PythonLanguageServerConfig" });
export type PythonLanguageServerConfig = typeof PythonLanguageServerConfig.Type;

/**
 * Configuration options for basedpyright Language Server.
 *
 * basedpyright handles completion, hover, go-to-definition, and diagnostics,
 * but we only use it for diagnostics.
 */
export const BasedpyrightServerConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "BasedpyrightServerConfig" });
export type BasedpyrightServerConfig = typeof BasedpyrightServerConfig.Type;

/**
 * Configuration options for Ty Language Server.
 *
 * ty handles completion, hover, go-to-definition, and diagnostics,
 * but we only use it for diagnostics.
 */
export const TyLanguageServerConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "TyLanguageServerConfig" });
export type TyLanguageServerConfig = typeof TyLanguageServerConfig.Type;

/**
 * Configuration options for Pyrefly Language Server.
 *
 * Pyrefly handles completion, hover, go-to-definition, and diagnostics.
 */
export const PyreflyLanguageServerConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "PyreflyLanguageServerConfig" });
export type PyreflyLanguageServerConfig =
  typeof PyreflyLanguageServerConfig.Type;

/**
 * Configuration options for language servers.
 */
export const LanguageServersConfig = Schema.Struct({
  pylsp: Schema.optional(PythonLanguageServerConfig),
  basedpyright: Schema.optional(BasedpyrightServerConfig),
  ty: Schema.optional(TyLanguageServerConfig),
  pyrefly: Schema.optional(PyreflyLanguageServerConfig),
}).annotate({ identifier: "LanguageServersConfig" });
export type LanguageServersConfig = typeof LanguageServersConfig.Type;

/**
 * Configuration options for diagnostics.
 */
export const DiagnosticsConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  sql_linter: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "DiagnosticsConfig" });
export type DiagnosticsConfig = typeof DiagnosticsConfig.Type;

/**
 * Configuration for lint rule selection.
 *
 * Follows ruff-inspired semantics for selecting which rules to run
 * during `marimo check`.
 */
export const LintConfig = Schema.Struct({
  select: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
  ignore: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "LintConfig" });
export type LintConfig = typeof LintConfig.Type;

/**
 * Configuration for experimental features.
 *
 * Features exposed on the frontend must match the frontend config.
 */
export const ExperimentalConfig = Schema.Struct({
  markdown: Schema.optional(Schema.Boolean),
  wasm_layouts: Schema.optional(Schema.Boolean),
  external_agents: Schema.optional(Schema.Boolean),
  isolate_apps: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  debugger: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  line_timing: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
  execution_type: Schema.Literals(["relaxed", "strict"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "relaxed"),
        Schema.decodeUnknownEffect(Schema.Literals(["relaxed", "strict"])),
      ),
    ),
  ),
}).annotate({ identifier: "ExperimentalConfig" });
export type ExperimentalConfig = typeof ExperimentalConfig.Type;

/**
 * Configuration for snippets.
 */
export const SnippetsConfig = Schema.Struct({
  custom_paths: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(Schema.String)),
      ),
    ),
  ),
  include_default_snippets: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => true),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "SnippetsConfig" });
export type SnippetsConfig = typeof SnippetsConfig.Type;

/**
 * Configuration for datasources panel.
 */
export const DatasourcesConfig = Schema.Struct({
  auto_discover_schemas: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.Literal("auto")]),
  ),
  auto_discover_tables: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.Literal("auto")]),
  ),
  auto_discover_columns: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.Literal("auto")]),
  ),
}).annotate({ identifier: "DatasourcesConfig" });
export type DatasourcesConfig = typeof DatasourcesConfig.Type;

/**
 * Configuration for an additional file browser root.
 */
export const FolderConfig = Schema.Struct({
  path: Schema.String,
  name: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "FolderConfig" });
export type FolderConfig = typeof FolderConfig.Type;

/**
 * Configuration for the file browser panel.
 */
export const FileBrowserConfig = Schema.Struct({
  folders: Schema.Array(FolderConfig).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(Schema.Array(FolderConfig)),
      ),
    ),
  ),
}).annotate({ identifier: "FileBrowserConfig" });
export type FileBrowserConfig = typeof FileBrowserConfig.Type;

/**
 * Configuration for sharing features.
 */
export const SharingConfig = Schema.Struct({
  html: Schema.optional(Schema.Boolean),
  wasm: Schema.optional(Schema.Boolean),
  molab: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "SharingConfig" });
export type SharingConfig = typeof SharingConfig.Type;

/**
 * Configuration for STDIO transport MCP servers
 */
export const MCPServerStdioConfig = Schema.Struct({
  __marimo_transport__: Schema.Literal("stdio"),
  command: Schema.String,
  args: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  env: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  ),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
}).annotate({ identifier: "MCPServerStdioConfig" });
export type MCPServerStdioConfig = typeof MCPServerStdioConfig.Type;

/**
 * Configuration for Streamable HTTP transport MCP servers
 */
export const MCPServerStreamableHttpConfig = Schema.Struct({
  __marimo_transport__: Schema.Literal("http"),
  url: Schema.String,
  headers: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  ),
  timeout: Schema.optional(Schema.NullOr(Schema.Number)),
  env: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  ),
  disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
}).annotate({ identifier: "MCPServerStreamableHttpConfig" });
export type MCPServerStreamableHttpConfig =
  typeof MCPServerStreamableHttpConfig.Type;

/**
 * Configuration for MCP servers
 *
 * Note: the field name `mcpServers` is camelCased to match MCP server
 * config conventions used by popular AI applications (e.g. Cursor, Claude Desktop, etc.)
 */
export const MCPConfig = Schema.Struct({
  mcpServers: Schema.Record(
    Schema.String,
    Schema.Union([MCPServerStdioConfig, MCPServerStreamableHttpConfig]),
  ).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(
          Schema.Record(
            Schema.String,
            Schema.Union([MCPServerStdioConfig, MCPServerStreamableHttpConfig]),
          ),
        ),
      ),
    ),
  ),
  presets: Schema.Array(Schema.Literals(["context7", "marimo"])).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => []),
        Schema.decodeUnknownEffect(
          Schema.Array(Schema.Literals(["context7", "marimo"])),
        ),
      ),
    ),
  ),
}).annotate({ identifier: "MCPConfig" });
export type MCPConfig = typeof MCPConfig.Type;

/**
 * Configuration for an external Python environment in edit mode.
 *
 * Launches the notebook kernel in an existing virtualenv. Applies to
 * single notebooks and directories when editing without `--sandbox`.
 */
export const VenvConfig = Schema.Struct({
  path: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
  writable: Schema.Boolean.pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => false),
        Schema.decodeUnknownEffect(Schema.Boolean),
      ),
    ),
  ),
}).annotate({ identifier: "VenvConfig" });
export type VenvConfig = typeof VenvConfig.Type;

/**
 * Configuration for a single cache store.
 */
export const StoreConfig = Schema.Struct({
  type: Schema.Union([
    Schema.Literals(["file", "redis", "rest", "tiered"]),
    Schema.String,
  ]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "file"),
        Schema.decodeUnknownEffect(
          Schema.Union([
            Schema.Literals(["file", "redis", "rest", "tiered"]),
            Schema.String,
          ]),
        ),
      ),
    ),
  ),
  args: Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.Unknown),
        ),
      ),
    ),
  ),
}).annotate({ identifier: "StoreConfig" });
export type StoreConfig = typeof StoreConfig.Type;

/**
 * Configuration for caching.
 */
export const CacheConfig = Schema.Struct({
  verification: Schema.Literals(["off", "on", "strict"]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "off"),
        Schema.decodeUnknownEffect(Schema.Literals(["off", "on", "strict"])),
      ),
    ),
  ),
  store: Schema.NullOr(
    Schema.Union([Schema.Array(StoreConfig), StoreConfig]),
  ).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(
          Schema.NullOr(Schema.Union([Schema.Array(StoreConfig), StoreConfig])),
        ),
      ),
    ),
  ),
  loader: Schema.Union([
    Schema.Literals(["json", "lazy", "pickle"]),
    Schema.String,
  ]).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => "lazy"),
        Schema.decodeUnknownEffect(
          Schema.Union([
            Schema.Literals(["json", "lazy", "pickle"]),
            Schema.String,
          ]),
        ),
      ),
    ),
  ),
}).annotate({ identifier: "CacheConfig" });
export type CacheConfig = typeof CacheConfig.Type;

/**
 * Cache-signing trust and identity.
 */
export const SigningConfig = Schema.Struct({
  trusted_signers: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => ({})),
        Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String)),
      ),
    ),
  ),
  private_key_path: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(Schema.String)),
      ),
    ),
  ),
}).annotate({ identifier: "SigningConfig" });
export type SigningConfig = typeof SigningConfig.Type;

/**
 * Configuration for the marimo editor
 */
export const MarimoConfig = Schema.Struct({
  completion: Schema.optional(CompletionConfig),
  display: Schema.optional(DisplayConfig),
  formatting: Schema.optional(FormattingConfig),
  keymap: Schema.optional(KeymapConfig),
  runtime: Schema.optional(RuntimeConfig),
  save: Schema.optional(SaveConfig),
  server: Schema.optional(ServerConfig),
  package_management: Schema.optional(PackageManagementConfig),
  ai: Schema.optional(AiConfig),
  language_servers: Schema.optional(LanguageServersConfig),
  diagnostics: Schema.optional(DiagnosticsConfig),
  lint: Schema.optional(LintConfig),
  experimental: Schema.optional(ExperimentalConfig),
  snippets: Schema.optional(SnippetsConfig),
  datasources: Schema.optional(DatasourcesConfig),
  file_browser: Schema.NullOr(FileBrowserConfig).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(FileBrowserConfig)),
      ),
    ),
  ),
  sharing: Schema.NullOr(SharingConfig).pipe(
    Schema.withDecodingDefaultType(
      Effect.flatMap(
        Effect.sync(() => null),
        Schema.decodeUnknownEffect(Schema.NullOr(SharingConfig)),
      ),
    ),
  ),
  mcp: Schema.optional(MCPConfig),
  venv: Schema.optional(VenvConfig),
  cache: Schema.optional(CacheConfig),
  signing: Schema.optional(SigningConfig),
}).annotate({ identifier: "MarimoConfig" });
export type MarimoConfig = typeof MarimoConfig.Type;

/**
 * Response for ``get-configuration``.
 */
export const GetConfigurationResponse = Schema.Struct({
  config: MarimoConfig,
}).annotate({ identifier: "GetConfigurationResponse" });
export type GetConfigurationResponse = typeof GetConfigurationResponse.Type;

/**
 * Response for ``set-display-theme``.
 */
export const SetDisplayThemeResponse = Schema.Struct({
  success: Schema.Boolean,
}).annotate({ identifier: "SetDisplayThemeResponse" });
export type SetDisplayThemeResponse = typeof SetDisplayThemeResponse.Type;

/**
 * Cell outputs replayed from live memory or a saved-session sidecar.
 */
export const ReadNotebookOutputsResponse = Schema.Struct({
  cells: Schema.Array(CellOutputReplay),
}).annotate({ identifier: "ReadNotebookOutputsResponse" });
export type ReadNotebookOutputsResponse =
  typeof ReadNotebookOutputsResponse.Type;

type CommandTransport<E, R> = (
  command: typeof Command.Encoded,
) => Effect.Effect<unknown, E, R>;

/**
 * Validate the complete outgoing command, send it verbatim, and parse the
 * response against the command's declared success schema.
 */
const dispatch = <Success extends Schema.Top, E, R>(
  send: CommandTransport<E, R>,
  command: typeof Command.Encoded,
  success: Success,
): Effect.Effect<
  Success["Type"],
  E | Schema.SchemaError,
  R | Success["DecodingServices"]
> =>
  Effect.flatMap(Schema.decodeEffect(Command)(command), () =>
    Effect.flatMap(send(command), Schema.decodeUnknownEffect(success)),
  );

/**
 * Named extension methods over the private owned command protocol.
 *
 * Ordinary extension code never constructs or switches over the raw union.
 */
export const makeCommandClient = <E, R>(send: CommandTransport<E, R>) => ({
  execute: (params: Omit<typeof Execute.Encoded, "kind">) => {
    const command = {
      kind: "execute",
      ...params,
    } satisfies typeof Execute.Encoded;
    return dispatch(send, command, ListSessionsResponse);
  },
  updateUiElement: (params: Omit<typeof UpdateUiElement.Encoded, "kind">) => {
    const command = {
      kind: "update-ui-element",
      ...params,
    } satisfies typeof UpdateUiElement.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  setModelValue: (params: Omit<typeof SetModelValue.Encoded, "kind">) => {
    const command = {
      kind: "set-model-value",
      ...params,
    } satisfies typeof SetModelValue.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  invokeFunction: (params: Omit<typeof InvokeFunction.Encoded, "kind">) => {
    const command = {
      kind: "invoke-function",
      ...params,
    } satisfies typeof InvokeFunction.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  interrupt: (params: Omit<typeof Interrupt.Encoded, "kind">) => {
    const command = {
      kind: "interrupt",
      ...params,
    } satisfies typeof Interrupt.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  deleteCell: (params: Omit<typeof DeleteCell.Encoded, "kind">) => {
    const command = {
      kind: "delete-cell",
      ...params,
    } satisfies typeof DeleteCell.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  listSqlSchemas: (params: Omit<typeof ListSqlSchemas.Encoded, "kind">) => {
    const command = {
      kind: "list-sql-schemas",
      ...params,
    } satisfies typeof ListSqlSchemas.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  listSqlTables: (params: Omit<typeof ListSqlTables.Encoded, "kind">) => {
    const command = {
      kind: "list-sql-tables",
      ...params,
    } satisfies typeof ListSqlTables.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  sendStdin: (params: Omit<typeof SendStdin.Encoded, "kind">) => {
    const command = {
      kind: "send-stdin",
      ...params,
    } satisfies typeof SendStdin.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  closeSession: (params: Omit<typeof CloseSession.Encoded, "kind">) => {
    const command = {
      kind: "close-session",
      ...params,
    } satisfies typeof CloseSession.Encoded;
    return dispatch(send, command, ListSessionsResponse);
  },
  restartSession: (params: Omit<typeof RestartSession.Encoded, "kind">) => {
    const command = {
      kind: "restart-session",
      ...params,
    } satisfies typeof RestartSession.Encoded;
    return dispatch(send, command, ListSessionsResponse);
  },
  moveSession: (params: Omit<typeof MoveSession.Encoded, "kind">) => {
    const command = {
      kind: "move-session",
      ...params,
    } satisfies typeof MoveSession.Encoded;
    return dispatch(send, command, ListSessionsResponse);
  },
  listSessions: (params: Record<string, never>) => {
    const command = {
      kind: "list-sessions",
      ...params,
    } satisfies typeof ListSessions.Encoded;
    return dispatch(send, command, ListSessionsResponse);
  },
  shutdownAllSessions: (params: Record<string, never>) => {
    const command = {
      kind: "shutdown-all-sessions",
      ...params,
    } satisfies typeof ShutdownAllSessions.Encoded;
    return dispatch(send, command, ListSessionsResponse);
  },
  executeScratchpad: (
    params: Omit<typeof ExecuteScratchpad.Encoded, "kind">,
  ) => {
    const command = {
      kind: "execute-scratchpad",
      ...params,
    } satisfies typeof ExecuteScratchpad.Encoded;
    return dispatch(send, command, Schema.Null);
  },
  listPackages: (params: Omit<typeof ListPackages.Encoded, "kind">) => {
    const command = {
      kind: "list-packages",
      ...params,
    } satisfies typeof ListPackages.Encoded;
    return dispatch(send, command, ListPackagesResponse);
  },
  getDependencyTree: (
    params: Omit<typeof GetDependencyTree.Encoded, "kind">,
  ) => {
    const command = {
      kind: "get-dependency-tree",
      ...params,
    } satisfies typeof GetDependencyTree.Encoded;
    return dispatch(send, command, DependencyTreeResponse);
  },
  printNotebook: (params: Omit<typeof PrintNotebook.Encoded, "kind">) => {
    const command = {
      kind: "print-notebook",
      ...params,
    } satisfies typeof PrintNotebook.Encoded;
    return dispatch(send, command, PrintNotebookResult);
  },
  parseNotebook: (params: Omit<typeof ParseNotebook.Encoded, "kind">) => {
    const command = {
      kind: "parse-notebook",
      ...params,
    } satisfies typeof ParseNotebook.Encoded;
    return dispatch(send, command, ParseNotebookResult);
  },
  getConfiguration: (params: Omit<typeof GetConfiguration.Encoded, "kind">) => {
    const command = {
      kind: "get-configuration",
      ...params,
    } satisfies typeof GetConfiguration.Encoded;
    return dispatch(send, command, GetConfigurationResponse);
  },
  updateConfiguration: (
    params: Omit<typeof UpdateConfiguration.Encoded, "kind">,
  ) => {
    const command = {
      kind: "update-configuration",
      ...params,
    } satisfies typeof UpdateConfiguration.Encoded;
    return dispatch(send, command, MarimoConfig);
  },
  setDisplayTheme: (params: Omit<typeof SetDisplayTheme.Encoded, "kind">) => {
    const command = {
      kind: "set-display-theme",
      ...params,
    } satisfies typeof SetDisplayTheme.Encoded;
    return dispatch(send, command, SetDisplayThemeResponse);
  },
  readNotebookOutputs: (
    params: Omit<typeof ReadNotebookOutputs.Encoded, "kind">,
  ) => {
    const command = {
      kind: "read-notebook-outputs",
      ...params,
    } satisfies typeof ReadNotebookOutputs.Encoded;
    return dispatch(send, command, ReadNotebookOutputsResponse);
  },
  exportHtml: (params: Omit<typeof ExportHtml.Encoded, "kind">) => {
    const command = {
      kind: "export-html",
      ...params,
    } satisfies typeof ExportHtml.Encoded;
    return dispatch(send, command, Schema.String);
  },
  exportIpynb: (params: Omit<typeof ExportIpynb.Encoded, "kind">) => {
    const command = {
      kind: "export-ipynb",
      ...params,
    } satisfies typeof ExportIpynb.Encoded;
    return dispatch(send, command, Schema.String);
  },
  exportMarkdown: (params: Omit<typeof ExportMarkdown.Encoded, "kind">) => {
    const command = {
      kind: "export-markdown",
      ...params,
    } satisfies typeof ExportMarkdown.Encoded;
    return dispatch(send, command, Schema.String);
  },
});
