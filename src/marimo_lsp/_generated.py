# Copyright 2026 Marimo. All rights reserved.
# Generated from NotebookCodec.Rpcs by `just codegen`. Do not edit.

"""The notebook codec's wire types and Python handler interface."""

from abc import ABC, abstractmethod
from typing import Any, assert_never

import msgspec
from marimo._core import protocol


class Notebook(msgspec.Struct, frozen=True):
    """The Notebook record carried by codec calls and results."""

    cells: list[protocol.CellInput]
    app_config: dict[str, Any]
    header: str | None = None


class Decode:
    """Call and result for the Decode RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="Decode"):
        """The payload carried by this request."""

        payload: str

    type Result = Notebook


class Encode:
    """Call and result for the Encode RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="Encode"):
        """The payload carried by this request."""

        payload: Notebook

    type Result = str


type Call = Decode.Call | Encode.Call
_decoder = msgspec.json.Decoder[Call](Call)


class Rpcs(ABC):
    """Implement one handler per RPC and expose dispatch to Pyodide."""

    @abstractmethod
    def decode(self, call: Decode.Call, /) -> Decode.Result:
        """Handle the Decode request."""

    @abstractmethod
    def encode(self, call: Encode.Call, /) -> Encode.Result:
        """Handle the Encode request."""

    def dispatch(self, request: str) -> str:
        """Decode an Effect request and return its handler's JSON-encoded result."""
        call = _decoder.decode(request)
        match call:
            case Decode.Call():
                result = self.decode(call)
            case Encode.Call():
                result = self.encode(call)
            case _:
                assert_never(call)
        return msgspec.json.encode(result).decode()
