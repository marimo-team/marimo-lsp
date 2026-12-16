# Copyright 2026 Marimo. All rights reserved.

"""Run the host's edit fixtures against the pinned version of marimo.

The TypeScript suite sends all cases on standard input. Each case starts
from the same document. Only the fields shared by both hosts are compared.
"""

import sys
from unittest.mock import Mock

import msgspec
from marimo._core import protocol
from marimo._core.document import Document, DocumentCell
from marimo._core.errors import Invalid, PreconditionFailed
from marimo._core.executions import Executions
from marimo._core.notebook import Notebook
from marimo._core.stream import Stream


class Case(msgspec.Struct):
    case: str
    body: protocol.EditRequest
    prepare: protocol.EditRequest | None = None


class Edits(msgspec.Struct):
    initial: list[dict]
    cases: list[Case]


def apply_edit(initial: Document, case: Case) -> dict[str, object]:
    """Return the outcome and events of the edit, excluding any setup changes."""
    stream = Stream()
    notebook = Notebook(
        protocol.NotebookId("n1"), initial, Executions(), Mock(spec_set=[]), stream
    )
    if case.prepare:
        notebook.edit(case.prepare.changes, request_id="prepare").unwrap()
    start = stream.last_id
    try:
        reply = notebook.edit(case.body.changes, request_id="edit").unwrap()
    except Invalid:
        return {"status": 400}
    except PreconditionFailed as error:
        return {
            "status": 412,
            "index": error.index,
            "cell": error.cell.id if error.cell else None,
        }

    writes: list[dict[str, object]] = []
    events = stream.since(start)
    assert events is not None
    for item in events:
        match item.event:
            case protocol.CellEvent(record=cell):
                writes.append(
                    {"_tag": "Cell", "cell": {"id": cell.id, "version": cell.version}}
                )
            case protocol.CellRemovedEvent(data=data):
                writes.append({"_tag": "CellRemoved", "id": data.id})
            case protocol.DocumentEvent(record=document):
                writes.append(
                    {"_tag": "Document", "record": {"version": document.version}}
                )
            case _:
                raise AssertionError(item.event)

    return {
        "status": 200,
        "record": {
            "etag": reply.document.etag,
            "order": reply.document.order,
            "order_etag": reply.document.order_etag,
            "version": reply.document.version,
        },
        "cells": [
            {
                "id": cell.id,
                "code": cell.code,
                "name": cell.name,
                "config": cell.config,
                "etag": cell.etag,
            }
            for cell in notebook.document
        ],
        "touched": {
            key: None
            if value is None
            else {"version": value.version, "etag": value.etag}
            for key, value in reply.cells.items()
        },
        "writes": writes,
    }


if __name__ == "__main__":
    edits = msgspec.json.decode(sys.stdin.buffer.read(), type=Edits)
    initial = Document((DocumentCell(**cell) for cell in edits.initial), {})
    outcomes = {case.case: apply_edit(initial, case) for case in edits.cases}
    sys.stdout.buffer.write(msgspec.json.encode(outcomes))
