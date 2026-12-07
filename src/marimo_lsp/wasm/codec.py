# Copyright 2026 Marimo. All rights reserved.

"""Read and write notebook files with marimo's own parser and writer.

VS Code's serializer calls these, so a file the extension saves is the file
marimo would save. Cells come back with the ids a marimo session gives the
same file, so a notebook other clients open by path agrees on its ids.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import msgspec
from marimo._ast import load
from marimo._ast.cell import CellConfig
from marimo._ast.cell_id import notebook_cell_ids
from marimo._ast.names import DEFAULT_CELL_NAME
from marimo._ast.parse import parse_notebook
from marimo._messaging.notebook import NotebookCell
from marimo._server.app_defaults import AppDefaults
from marimo._session.notebook.file_manager import app_config
from marimo._session.notebook.writer import NotebookWriter, cells_to_ir
from marimo._types.ids import CellId_t


class Cell(msgspec.Struct, frozen=True):
    """A cell as the extension and the host mirror exchange it."""

    id: str
    code: str
    name: str = DEFAULT_CELL_NAME
    config: dict[str, Any] = msgspec.field(default_factory=dict)


class Notebook(msgspec.Struct, frozen=True):
    """A notebook file's contents."""

    cells: list[Cell]
    app_config: dict[str, Any]
    header: str | None = None


def decode(source: str, filename: str) -> str:
    """Parse a notebook file into its cells, app config, and header.

    An empty file is a new notebook with one empty cell, as marimo opens it.

    Raises
    ------
    MarimoFileError
        If the file is not a marimo notebook.
    SyntaxError
        If the file cannot be parsed.
    """
    parsed = parse_notebook(source, filepath=filename)
    config = app_config(parsed, AppDefaults()).asdict_difference()
    cells = [] if parsed is None else load.source_cells(parsed)
    if not cells:
        cells = [
            NotebookCell(
                id=notebook_cell_ids().create_cell_id(),
                code="",
                name=DEFAULT_CELL_NAME,
                config=CellConfig(),
            )
        ]
    header = parsed.header.value if parsed is not None and parsed.header else None
    notebook = Notebook(
        cells=[
            Cell(
                id=cell.id,
                code=cell.code,
                name=cell.name,
                config=cell.config.asdict(),
            )
            for cell in cells
        ],
        app_config=config,
        header=header or None,
    )
    return msgspec.json.encode(notebook).decode()


def encode(raw: str, filename: str) -> str:
    """Write a notebook's cells, app config, and header as marimo source."""
    notebook = msgspec.json.decode(raw, type=Notebook)
    ir = cells_to_ir(
        (to_notebook_cell(cell) for cell in notebook.cells),
        notebook.app_config,
        header=notebook.header,
    )
    return NotebookWriter().write_ir(Path(filename), notebook=ir, persist=False)


def to_notebook_cell(cell: Cell) -> NotebookCell:
    """Return the editor-model cell for an exchanged cell."""
    return NotebookCell(
        id=CellId_t(cell.id),
        code=cell.code,
        name=cell.name,
        config=CellConfig.from_dict(cell.config),
    )
