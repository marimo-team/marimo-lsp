# Copyright 2026 Marimo. All rights reserved.

"""Exercise the JSON calls and exits exchanged with the Pyodide worker."""

import json
from pathlib import Path

from marimo_lsp import rpc

NOTEBOOKS = Path(__file__).parents[1] / "extension" / "tests" / "fixtures" / "notebooks"


def _call(tag: str, payload: object) -> dict:
    request = json.dumps({"tag": tag, "payload": payload})
    return json.loads(rpc.call(request))


def test_notebook_round_trip() -> None:
    source = (NOTEBOOKS / "canonical.txt").read_text(encoding="utf-8")
    decoded = _call("Decode", source)
    assert decoded["_tag"] == "Success"
    assert _call("Encode", decoded["value"]) == {"_tag": "Success", "value": source}


def test_invalid_source_returns_a_codec_error() -> None:
    assert _call("Decode", "import marimo\nprint(1)") == {
        "_tag": "Failure",
        "cause": [
            {
                "_tag": "Fail",
                "error": {
                    "_tag": "MarimoLibrary.CodecError",
                    "message": "`marimo.App` definition expected.",
                },
            }
        ],
    }


def test_analyze_and_release() -> None:
    key = "editor"
    cells = [
        {"id": "first", "code": "x = 1"},
        {"id": "second", "code": "y = x + 1"},
    ]
    analysis = _call("Analyze", {"key": key, "cells": cells})
    released = _call("ReleaseAnalysis", key)

    assert analysis["_tag"] == "Success"
    assert analysis["value"]["second"]["parents"] == ["first"]
    assert released == {"_tag": "Success", "value": None}
