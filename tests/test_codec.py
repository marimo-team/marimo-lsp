# Copyright 2026 Marimo. All rights reserved.

"""Check that the codec and a native marimo session agree on ids and source."""

from __future__ import annotations

import shutil
from pathlib import Path

import msgspec
import pytest
from marimo._session.notebook.file_manager import AppFileManager

from marimo_lsp.codec import Notebook, decode, encode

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

    decoded = msgspec.json.decode(decode(source.read_text(), str(path)), type=Notebook)

    assert [cell.id for cell in decoded.cells] == list(
        session.app.cell_manager.cell_ids()
    )
    assert encode(msgspec.json.encode(decoded).decode(), str(path)) == (
        session.to_code()
    )


def test_an_empty_file_is_a_notebook_with_one_empty_cell() -> None:
    decoded = msgspec.json.decode(decode("", "new.py"), type=Notebook)

    assert [(cell.code, cell.name) for cell in decoded.cells] == [("", "_")]
