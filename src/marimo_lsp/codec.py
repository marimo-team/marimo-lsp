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
from marimo._core import protocol
from marimo._messaging.notebook import NotebookCell
from marimo._server.app_defaults import AppDefaults
from marimo._session.notebook.file_manager import app_config
from marimo._session.notebook.writer import NotebookWriter, cells_to_ir


class Notebook(msgspec.Struct, frozen=True):
    """A notebook file's contents."""

    cells: list[protocol.CellInput]
    app_config: dict[str, Any]
    header: str | None = None


def decode(source: str, filename: str) -> Notebook:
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
    return Notebook(
        cells=[
            msgspec.convert(cell, type=protocol.CellInput, from_attributes=True)
            for cell in cells
        ],
        app_config=config,
        header=header or None,
    )


def encode(notebook: Notebook, filename: str) -> str:
    """Write a notebook's cells, app config, and header as marimo source."""
    ir = cells_to_ir(
        (_to_notebook_cell(cell) for cell in notebook.cells),
        notebook.app_config,
        header=notebook.header,
    )
    return NotebookWriter().write_ir(Path(filename), notebook=ir, persist=False)


def call(method: str, payload: str) -> str:
    """Handle one NotebookCodec RPC from Pyodide and return its JSON result."""
    # VS Code supplies only the document. The suffix selects the writer in
    # the interpreter's private filesystem.
    filename = "notebook.py"
    match method:
        case "Decode":
            result = decode(msgspec.json.decode(payload, type=str), filename)
        case "Encode":
            result = encode(msgspec.json.decode(payload, type=Notebook), filename)
        case _:
            message = f"Unknown codec method: {method}"
            raise ValueError(message)
    return msgspec.json.encode(result).decode()


def _to_notebook_cell(cell: protocol.CellInput) -> NotebookCell:
    # CellInput lets the editor omit the config on a newly inserted cell.
    return msgspec.convert(
        {"config": {}, **msgspec.to_builtins(cell)}, type=NotebookCell
    )
