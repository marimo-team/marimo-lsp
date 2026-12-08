# Copyright 2026 Marimo. All rights reserved.

"""Convert between marimo Python source and the notebook VS Code edits."""

from __future__ import annotations

from pathlib import Path
from typing import override

import msgspec
from marimo._ast.load import source_cells
from marimo._ast.parse import MarimoFileError
from marimo._core import protocol
from marimo._messaging.notebook import NotebookCell
from marimo._schemas.serialization import CellDef
from marimo._server.app_defaults import AppDefaults
from marimo._session.notebook.file_manager import app_config
from marimo._session.notebook.serializer import PythonNotebookSerializer
from marimo._session.notebook.writer import NotebookWriter, cells_to_ir

from marimo_lsp._generated import CodecError, Decode, Encode, Notebook, Rpcs
from marimo_lsp.result import Err, Ok


def decode(source: str, filename: str) -> Notebook:
    """Parse the supplied source with the cell IDs a marimo session would assign.

    The filename identifies the source in parser errors. A notebook without
    cells opens with one empty cell, as it does in the marimo editor.
    """
    parsed = PythonNotebookSerializer().deserialize(source, filepath=filename)
    if not parsed.cells:
        parsed.cells.append(CellDef())
    return Notebook(
        cells=msgspec.convert(
            source_cells(parsed), type=list[protocol.CellInput], from_attributes=True
        ),
        app_config=app_config(parsed, AppDefaults()).asdict_difference(),
        header=(parsed.header.value or None) if parsed.header else None,
    )


def encode(notebook: Notebook, filename: str) -> str:
    """Return the source marimo would write to `filename`, without saving it.

    The writer preserves the header on disk when available and otherwise
    uses the header the editor received on decode.
    """
    # A newly inserted CellInput can omit its config. The writer expects one.
    cells = msgspec.convert(
        [{"config": {}, **msgspec.to_builtins(cell)} for cell in notebook.cells],
        type=list[NotebookCell],
    )
    ir = cells_to_ir(cells, notebook.app_config, header=notebook.header)
    return NotebookWriter().write_ir(Path(filename), notebook=ir, persist=False)


class _Codec(Rpcs):
    """VS Code supplies no filename. The .py suffix selects marimo's Python writer."""

    @override
    def decode(self, call: Decode.Call, /) -> Decode.Result:
        try:
            return Ok(decode(call.payload, "notebook.py"))
        except (MarimoFileError, SyntaxError, ValueError) as exc:
            return Err(CodecError(message=str(exc)))

    @override
    def encode(self, call: Encode.Call, /) -> Encode.Result:
        try:
            return Ok(encode(call.payload, "notebook.py"))
        except (OSError, SyntaxError, ValueError) as exc:
            return Err(CodecError(message=str(exc)))


call = _Codec().dispatch
