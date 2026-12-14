# Copyright 2026 Marimo. All rights reserved.
# Generated from MarimoLibrary.Rpcs by `just codegen`. Do not edit.

"""The bundled library's RPC types and Python handler interface."""

import typing
from abc import ABC, abstractmethod

import msgspec
from marimo._core import protocol

from marimo_lsp import result


class Notebook(msgspec.Struct, frozen=True):
    """The Notebook record used by the marimo library RPCs."""

    cells: list[protocol.CellInput]
    app_config: dict[str, typing.Any]
    header: str | None = None


class CodecError(
    msgspec.Struct, frozen=True, tag_field="_tag", tag="MarimoLibrary.CodecError"
):
    """The CodecError record used by the marimo library RPCs."""

    message: str


class AnalysisRequest(msgspec.Struct, frozen=True):
    """The AnalysisRequest record used by the marimo library RPCs."""

    key: str
    cells: list[protocol.CellInput]


class CellAnalysis(msgspec.Struct, frozen=True):
    """The CellAnalysis record used by the marimo library RPCs."""

    defs: list[str]
    refs: list[str]
    parents: list[protocol.CellId]
    diagnostics: list[protocol.CellDiagnostic]
    local_name_ranges: list[protocol.Range]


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


class Analyze:
    """Call and result for the Analyze RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="Analyze"):
        """The payload carried by this request."""

        payload: AnalysisRequest

    type Result = result.Result[dict[protocol.CellId, CellAnalysis], typing.Never]


class ReleaseAnalysis:
    """Call and result for the ReleaseAnalysis RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="ReleaseAnalysis"):
        """The payload carried by this request."""

        payload: str

    type Result = result.Result[None, typing.Never]


type Call = Decode.Call | Encode.Call | Analyze.Call | ReleaseAnalysis.Call
_decoder = msgspec.json.Decoder[Call](Call)


class Rpcs(ABC):
    """Implement one handler per RPC and expose dispatch to Pyodide."""

    @abstractmethod
    def decode(self, call: Decode.Call, /) -> Decode.Result:
        """Handle the Decode request."""

    @abstractmethod
    def encode(self, call: Encode.Call, /) -> Encode.Result:
        """Handle the Encode request."""

    @abstractmethod
    def analyze(self, call: Analyze.Call, /) -> Analyze.Result:
        """Handle the Analyze request."""

    @abstractmethod
    def release_analysis(self, call: ReleaseAnalysis.Call, /) -> ReleaseAnalysis.Result:
        """Handle the ReleaseAnalysis request."""

    def dispatch(self, request: str) -> str:
        """Decode an Effect request and return its handler's exit as JSON."""
        call = _decoder.decode(request)
        match call:
            case Decode.Call():
                return result.encode_exit(self.decode(call))
            case Encode.Call():
                return result.encode_exit(self.encode(call))
            case Analyze.Call():
                return result.encode_exit(self.analyze(call))
            case ReleaseAnalysis.Call():
                return result.encode_exit(self.release_analysis(call))
