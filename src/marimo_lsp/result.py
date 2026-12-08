# Copyright 2026 Marimo. All rights reserved.

"""Encode marimo's typed handler results as Effect RPC exits for Pyodide."""

import msgspec
from marimo._core.result import Err, Ok, Result

__all__ = ["Err", "Ok", "Result", "encode_exit"]


def encode_exit(outcome: Result[object, object]) -> str:
    """Return the JSON exit that the Effect client decodes with the RPC's schemas."""
    if outcome.ok:
        exit_value = {"_tag": "Success", "value": outcome.value}
    else:
        exit_value = {
            "_tag": "Failure",
            "cause": [{"_tag": "Fail", "error": outcome.error}],
        }
    return msgspec.json.encode(exit_value).decode()
