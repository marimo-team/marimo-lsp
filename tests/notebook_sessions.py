# Copyright 2026 Marimo. All rights reserved.

"""Read the serializer fixtures with the same marimo version as the test kernel."""

import json
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from marimo._session.notebook.file_manager import AppFileManager

extension = Path(__file__).resolve().parents[1] / "extension"
sources = [
    *(extension / "tests/fixtures/notebooks").glob("*.txt"),
    *(extension / "tutorials").glob("*.py"),
]
sessions = {}
with TemporaryDirectory() as directory:
    for source in sorted(sources):
        path = Path(directory) / f"{source.stem}.py"
        shutil.copy(source, path)
        session = AppFileManager(str(path))
        sessions[source.name] = {
            "source": source.read_text(encoding="utf-8"),
            "saved": session.to_code(),
        }
json.dump(sessions, sys.stdout)
