import type * as vscode from "vscode";

import { NOTEBOOK_TYPE } from "../../../src/constants.ts";
import { Position } from "./Text.ts";
import { Uri } from "./Uri.ts";

export class NotebookCellData implements vscode.NotebookCellData {
  kind: vscode.NotebookCellKind;
  value: string;
  languageId: string;
  outputs?: vscode.NotebookCellOutput[];
  metadata?: { [key: string]: unknown };
  executionSummary?: vscode.NotebookCellExecutionSummary;
  constructor(
    kind: vscode.NotebookCellKind,
    value: string,
    languageId: string,
  ) {
    this.kind = kind;
    this.value = value;
    this.languageId = languageId;
  }
}

export class NotebookData implements vscode.NotebookData {
  cells: vscode.NotebookCellData[];
  metadata?: { [key: string]: unknown };
  constructor(cells: NotebookCellData[]) {
    this.cells = cells;
  }
}

export class NotebookCellOutput implements NotebookCellOutput {
  items: NotebookCellOutputItem[];
  metadata?: { [key: string]: unknown };
  constructor(
    items: NotebookCellOutputItem[],
    metadata?: { [key: string]: unknown },
  ) {
    this.items = items;
    this.metadata = metadata;
  }
}

export class NotebookCellOutputItem implements NotebookCellOutputItem {
  static text(
    value: string,
    mime: string = "text/plain",
  ): NotebookCellOutputItem {
    const encoder = new TextEncoder();
    return new NotebookCellOutputItem(encoder.encode(value), mime);
  }
  static json(
    value: unknown,
    mime: string = "application/json",
  ): NotebookCellOutputItem {
    const encoder = new TextEncoder();
    return new NotebookCellOutputItem(
      encoder.encode(JSON.stringify(value)),
      mime,
    );
  }
  static stdout(value: string): NotebookCellOutputItem {
    const encoder = new TextEncoder();
    return new NotebookCellOutputItem(
      encoder.encode(value),
      "application/vnd.code.notebook.stdout",
    );
  }
  static stderr(value: string): NotebookCellOutputItem {
    const encoder = new TextEncoder();
    return new NotebookCellOutputItem(
      encoder.encode(value),
      "application/vnd.code.notebook.stderr",
    );
  }
  static error(value: Error): NotebookCellOutputItem {
    const encoder = new TextEncoder();
    return new NotebookCellOutputItem(
      encoder.encode(
        JSON.stringify({
          name: value.name,
          message: value.message,
          stack: value.stack,
        }),
      ),
      "application/vnd.code.notebook.error",
    );
  }
  data: Uint8Array;
  mime: string;
  constructor(data: Uint8Array, mime: string) {
    this.data = data;
    this.mime = mime;
  }
}

export class NotebookRange implements vscode.NotebookRange {
  readonly start: number;
  readonly end: number;
  get isEmpty(): boolean {
    return this.start === this.end;
  }
  constructor(start: number, end: number) {
    this.start = start;
    this.end = end;
  }
  with(change: { start?: number; end?: number }): NotebookRange {
    const newStart = change.start ?? this.start;
    const newEnd = change.end ?? this.end;
    if (newStart === this.start && newEnd === this.end) {
      return this;
    }
    return new NotebookRange(newStart, newEnd);
  }
}

export class NotebookCell implements vscode.NotebookCell {
  index: number;
  readonly notebook: vscode.NotebookDocument;
  readonly kind: vscode.NotebookCellKind;
  readonly metadata: { readonly [key: string]: unknown };
  readonly outputs: readonly NotebookCellOutput[];
  readonly executionSummary: vscode.NotebookCellExecutionSummary | undefined;
  readonly document: vscode.TextDocument;

  constructor(
    notebook: vscode.NotebookDocument,
    data: vscode.NotebookCellData,
    index: number,
  ) {
    this.notebook = notebook;
    this.index = index;
    this.kind = data.kind;
    this.metadata = data.metadata ?? {};
    this.outputs = data.outputs ?? [];
    this.executionSummary = data.executionSummary;

    // Cells use a distinct scheme even when the notebook is a file. This
    // keeps a closed cell from being mistaken for an external file.
    const cellUri = Uri.from({
      scheme: "vscode-notebook-cell",
      authority: notebook.uri.authority,
      path: notebook.uri.path,
      query: notebook.uri.query,
      fragment: `cell-${index}`,
    });

    this.document = {
      uri: cellUri,
      fileName: cellUri.path,
      isUntitled: false,
      languageId: data.languageId,
      version: 1,
      isDirty: false,
      isClosed: false,
      eol: 1, // LF
      lineCount: 1,
      encoding: "utf-8",
      save: () => Promise.resolve(false),
      getText: () => data.value,
      getWordRangeAtPosition: () => undefined,
      validateRange: (range: vscode.Range) => range,
      validatePosition: (position: vscode.Position) => position,
      positionAt: () => new Position(0, 0),
      offsetAt: () => 0,
      lineAt: () => {
        throw new Error("lineAt not implemented");
      },
    };
  }
}

/**
 * Models an open notebook and its cells in memory.
 *
 * Edits take effect immediately. To notify listeners, publish the returned
 * event with `yield* code.notebookChange(notebook.editCell(0, "x = 1"))`.
 */
export class NotebookDocument implements vscode.NotebookDocument {
  readonly uri: Uri;
  readonly notebookType: string;
  readonly isDirty: boolean;
  readonly isUntitled: boolean;
  readonly metadata: Record<string, unknown>;

  #cells: NotebookCell[];
  #isClosed = false;
  #version = 1;

  get version(): number {
    return this.#version;
  }

  get cellCount(): number {
    return this.#cells.length;
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  constructor(notebookType: string, uri: Uri, content?: vscode.NotebookData) {
    this.uri = uri;
    this.notebookType = notebookType;
    this.isDirty = false;
    this.isUntitled = false;
    this.metadata = content?.metadata ?? {};

    const cellData = content?.cells ?? [];
    this.#cells = cellData.map(
      (data, index) => new NotebookCell(this, data, index),
    );
  }

  cellAt(index: number): vscode.NotebookCell {
    if (index < 0 || index >= this.#cells.length) {
      throw new Error(`Cell index ${index} out of bounds`);
    }
    return this.#cells[index];
  }

  /** Returns a copy of the list containing the live cell objects. */
  getCells(range?: vscode.NotebookRange): vscode.NotebookCell[] {
    return this.#cells.slice(range?.start, range?.end);
  }

  save() {
    return Promise.resolve(true);
  }

  close() {
    this.#isClosed = true;
  }

  /** Updates the existing text document and advances both the cell and notebook versions. */
  editCell(index: number, text: string): vscode.NotebookDocumentChangeEvent {
    const cell = this.cellAt(index);
    Object.assign(cell.document, {
      version: cell.document.version + 1,
      getText: () => text,
    });
    return this.#cellChange(cell, { document: cell.document });
  }

  /** Replaces metadata without changing the cell's text document version. */
  updateCellMetadata(index: number, metadata: vscode.NotebookCell["metadata"]) {
    const cell = this.cellAt(index);
    Object.assign(cell, { metadata });
    return this.#cellChange(cell, { metadata });
  }

  #cellChange(
    cell: vscode.NotebookCell,
    change: {
      document?: vscode.TextDocument;
      metadata?: vscode.NotebookCell["metadata"];
    },
  ): vscode.NotebookDocumentChangeEvent {
    this.#version++;
    return {
      notebook: this,
      metadata: undefined,
      contentChanges: [],
      cellChanges: [
        {
          cell,
          document: change.document,
          metadata: change.metadata,
          outputs: undefined,
          executionSummary: undefined,
        },
      ],
    };
  }

  /** Moving a cell preserves its VS Code handle and text document. */
  moveCell(from: number, to: number): vscode.NotebookDocumentChangeEvent {
    const [cell] = this.#cells.splice(from, 1);
    this.#cells.splice(to, 0, cell);
    this.#cells.forEach((cell, index) => {
      cell.index = index;
    });
    this.#version++;
    return {
      notebook: this,
      metadata: undefined,
      cellChanges: [],
      contentChanges: [
        {
          range: new NotebookRange(from, from + 1),
          removedCells: [cell],
          addedCells: [],
        },
        {
          range: new NotebookRange(to, to),
          removedCells: [],
          addedCells: [cell],
        },
      ],
    };
  }

  /** Inserts cells before the given index, or appends them at `cellCount`. */
  insertCells(index: number, cells: readonly vscode.NotebookCellData[]) {
    return this.replaceCells(cells, new NotebookRange(index, index));
  }

  /** Replaces the cells in the given range, or all cells when the range is omitted. */
  replaceCells(
    cells: readonly vscode.NotebookCellData[],
    range = new NotebookRange(0, this.cellCount),
  ): vscode.NotebookDocumentChangeEvent {
    const addedCells = cells.map(
      (data, offset) => new NotebookCell(this, data, range.start + offset),
    );
    const removedCells = this.#cells.splice(
      range.start,
      range.end - range.start,
      ...addedCells,
    );
    for (const cell of removedCells) {
      cell.index = -1;
    }
    for (let i = range.start + addedCells.length; i < this.cellCount; i++) {
      this.#cells[i].index = i;
    }
    this.#version++;

    return {
      notebook: this,
      metadata: undefined,
      cellChanges: [],
      contentChanges: [{ range, removedCells, addedCells }],
    };
  }
}

export function closeNotebookDocument(document: vscode.NotebookDocument) {
  if (document instanceof NotebookDocument) {
    document.close();
  }
}

export class NotebookEditor implements vscode.NotebookEditor {
  readonly notebook: vscode.NotebookDocument;
  readonly visibleRanges: vscode.NotebookRange[];
  readonly selection: vscode.NotebookRange;
  readonly selections: vscode.NotebookRange[];
  readonly viewColumn: vscode.ViewColumn | undefined;
  readonly revealRange: (range: vscode.NotebookRange) => Promise<void>;

  constructor(notebook: vscode.NotebookDocument) {
    this.notebook = notebook;
    this.visibleRanges = [];
    this.selection = new NotebookRange(0, 0);
    this.selections = [];
    this.viewColumn = undefined;
    this.revealRange = () => Promise.resolve();
  }
}

export function createTestNotebookDocument(
  uri: Uri | string,
  options: {
    data?: vscode.NotebookData;
    notebookType?: string;
  } = {},
): vscode.NotebookDocument {
  if (typeof uri === "string") {
    uri = Uri.file(uri);
  }
  return new NotebookDocument(
    options.notebookType ?? NOTEBOOK_TYPE,
    uri,
    options.data,
  );
}

export function createTestNotebookEditor(
  notebook: vscode.NotebookDocument,
): vscode.NotebookEditor {
  return new NotebookEditor(notebook);
}

export interface NotebookEditorOptions {
  readonly data?: NotebookData;
  readonly notebookType?: string;
}

export const makeNotebookEditor = (
  uri: string | Uri,
  options: NotebookEditorOptions = {},
) => createTestNotebookEditor(createTestNotebookDocument(uri, options));
