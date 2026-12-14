# Copyright 2026 Marimo. All rights reserved.

"""Serve the extension's library calls in the bundled Pyodide interpreter."""

from collections import defaultdict
from typing import override

import msgspec
from marimo._ast.parse import MarimoFileError
from marimo._core.document import Document, DocumentCell

from marimo_lsp import codec
from marimo_lsp._generated import (
    Analyze,
    CodecError,
    Decode,
    Encode,
    ReleaseAnalysis,
    Rpcs,
)
from marimo_lsp.analysis import NotebookAnalyzer
from marimo_lsp.result import Err, Ok


class _Handlers(Rpcs):
    """Handle notebook analysis and file conversion in the bundled interpreter."""

    def __init__(self) -> None:
        self._analyzers: defaultdict[str, NotebookAnalyzer] = defaultdict(
            NotebookAnalyzer
        )

    @override
    def analyze(self, call: Analyze.Call, /) -> Analyze.Result:
        """Analyze the cells in editor order using this notebook's cached state."""
        cells = (
            DocumentCell(
                cell.id, cell.code, "_" if cell.name is msgspec.UNSET else cell.name
            )
            for cell in call.payload.cells
        )
        document = Document(cells, app_config={})
        return Ok(self._analyzers[call.payload.key](document))

    @override
    def release_analysis(self, call: ReleaseAnalysis.Call, /) -> ReleaseAnalysis.Result:
        """Discard the dependency graph and name ranges for this notebook key."""
        self._analyzers.pop(call.payload, None)
        return Ok(None)

    @override
    def decode(self, call: Decode.Call, /) -> Decode.Result:
        # VS Code supplies no filename. The .py suffix selects marimo's Python format.
        try:
            return Ok(codec.decode(call.payload, "notebook.py"))
        except (MarimoFileError, SyntaxError, ValueError) as exc:
            return Err(CodecError(message=str(exc)))

    @override
    def encode(self, call: Encode.Call, /) -> Encode.Result:
        try:
            return Ok(codec.encode(call.payload, "notebook.py"))
        except (OSError, SyntaxError, ValueError) as exc:
            return Err(CodecError(message=str(exc)))


call = _Handlers().dispatch
