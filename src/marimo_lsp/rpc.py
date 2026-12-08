# Copyright 2026 Marimo. All rights reserved.

"""Serve the extension's library calls in the bundled Pyodide interpreter."""

from typing import override

from marimo._ast.parse import MarimoFileError

from marimo_lsp import codec
from marimo_lsp._generated import CodecError, Decode, Encode, Rpcs
from marimo_lsp.result import Err, Ok


class _Handlers(Rpcs):
    """VS Code supplies no filename. The .py suffix selects marimo's Python format."""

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
