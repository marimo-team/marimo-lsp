# Copyright 2026 Marimo. All rights reserved.

"""Serve the extension's library calls in the bundled Pyodide interpreter."""

from collections import defaultdict
from typing import override

import msgspec
from marimo._ast.parse import MarimoFileError
from marimo._core.document import Document, DocumentCell
from marimo._server.host.analysis import CellAnalyzer

from marimo_lsp import codec
from marimo_lsp._generated import (
    Analyze,
    CodecError,
    Decode,
    Encode,
    ReleaseAnalysis,
    Rpcs,
)
from marimo_lsp.result import Err, Ok


class _Handlers(Rpcs):
    """VS Code supplies no filename. The .py suffix selects marimo's Python format."""

    def __init__(self) -> None:
        self._analyzers: defaultdict[str, CellAnalyzer] = defaultdict(CellAnalyzer)

    @override
    def analyze(self, call: Analyze.Call, /) -> Analyze.Result:
        # Analysis depends on source, order and names (including setup).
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
        self._analyzers.pop(call.payload, None)
        return Ok(None)

    @override
    def decode(self, call: Decode.Call, /) -> Decode.Result:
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
