# Copyright 2026 Marimo. All rights reserved.

"""Check that the codec and a native marimo session agree on ids and source."""

from __future__ import annotations

import shutil
from pathlib import Path

import msgspec
import pytest
from marimo._session.notebook.file_manager import AppFileManager

from marimo_lsp.codec import Notebook, decode, encode
from marimo_lsp.rpc import call

ROOT = Path(__file__).parents[1]
NOTEBOOKS = sorted(
    [
        *(ROOT / "extension" / "tests" / "fixtures" / "notebooks").glob("*.txt"),
        *(ROOT / "extension" / "tutorials").glob("*.py"),
    ]
)


@pytest.mark.parametrize("source", NOTEBOOKS, ids=lambda path: path.name)
def test_codec_matches_a_marimo_session(source: Path, tmp_path: Path) -> None:
    path = tmp_path / f"{source.stem}.py"
    shutil.copy(source, path)
    session = AppFileManager(str(path))

    decoded = decode(source.read_text(), str(path))

    assert [cell.id for cell in decoded.cells] == list(
        session.app.cell_manager.cell_ids()
    )
    # The serializer only has the document. The writer must use its header
    # even when the original file is unavailable.
    assert encode(decoded, str(tmp_path / "copy.py")) == session.to_code()


def test_an_empty_file_is_a_notebook_with_one_empty_cell(tmp_path: Path) -> None:
    path = tmp_path / "new.py"
    path.touch()
    session = AppFileManager(str(path))
    decoded = decode("", str(path))

    assert [(cell.code, cell.name) for cell in decoded.cells] == [("", "_")]
    assert [cell.id for cell in decoded.cells] == list(
        session.app.cell_manager.cell_ids()
    )


def test_new_cell_accepts_core_cell_input_defaults(tmp_path: Path) -> None:
    filename = str(tmp_path / "notebook.py")
    raw = '{"cells":[{"id":"new0","code":"x = 1"}],"app_config":{},"header":null}'
    reopened = decode(
        encode(msgspec.json.decode(raw, type=Notebook), filename), filename
    )
    assert [(cell.code, cell.name) for cell in reopened.cells] == [("x = 1", "_")]


@pytest.mark.parametrize(
    "request_json",
    ['{"tag":"Missing","payload":""}', '{"tag":"Encode","payload":""}'],
)
def test_dispatch_rejects_unknown_calls_and_mismatched_payloads(
    request_json: str,
) -> None:
    with pytest.raises(msgspec.ValidationError):
        call(request_json)
