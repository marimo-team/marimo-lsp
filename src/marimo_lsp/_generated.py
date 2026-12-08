# Copyright 2026 Marimo. All rights reserved.
# Generated from NotebookCodec.Rpcs by `just codegen`. Do not edit.

"""The notebook codec's wire types and Python handler interface."""

import typing
from abc import ABC, abstractmethod

import msgspec
from marimo._core import protocol

from marimo_lsp import result


class Notebook(msgspec.Struct, frozen=True):
    """The Notebook record carried by codec calls and results."""

    cells: list[protocol.CellInput]
    app_config: dict[str, typing.Any]
    header: str | None = None


class CodecError(
    msgspec.Struct, frozen=True, tag_field="_tag", tag="NotebookCodec.CodecError"
):
    """The CodecError record carried by codec calls and results."""

    message: str


class Decode:
    """Call and result for the Decode RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="Decode"):
        """The payload carried by this request."""

        payload: str

    type Result = result.Result[Notebook, CodecError]


class Encode:
    """Call and result for the Encode RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="Encode"):
        """The payload carried by this request."""

        payload: Notebook

    type Result = result.Result[str, CodecError]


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
        """Decode an Effect request and return its handler's exit as JSON."""
        call = _decoder.decode(request)
        match call:
            case Decode.Call():
                outcome = self.decode(call)
            case Encode.Call():
                outcome = self.encode(call)
            case _:
                typing.assert_never(call)
        return result.encode_exit(outcome)
