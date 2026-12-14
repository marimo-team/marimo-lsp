# Copyright 2026 Marimo. All rights reserved.

"""Exercise the JSON calls and exits exchanged with the Pyodide worker."""

import json
from pathlib import Path
from unittest.mock import call, patch

from marimo_lsp import analysis, rpc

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


def test_local_name_ranges_follow_the_analysis_cache_lifetime() -> None:
    key = "editor"
    first = {"id": "first", "code": "x = 1"}
    second = {"id": "second", "code": "_y = x"}
    edit = {"id": "second", "code": "_y = x\n_y."}

    def analyze(*cells: dict) -> dict:
        return _call("Analyze", {"key": key, "cells": cells})["value"]

    with patch.object(
        analysis, "find_local_name_ranges", wraps=analysis.find_local_name_ranges
    ) as find_ranges:
        assert analyze(first, second)["second"]["parents"] == ["first"]
        analyze(second, first)
        edited = analyze(first, edit)["second"]
        assert edited["diagnostics"][0]["kind"] == "invalid-syntax"
        assert len(edited["local_name_ranges"]) == 2
        analyze(edit)
        analyze(first, edit)
        assert _call("ReleaseAnalysis", key) == {"_tag": "Success", "value": None}
        analyze(first)
        _call("ReleaseAnalysis", key)

    # Reordering reuses both cells. Removal and release each evict the first.
    assert find_ranges.call_args_list == [
        call(cell["code"]) for cell in (first, second, edit, first, first)
    ]
