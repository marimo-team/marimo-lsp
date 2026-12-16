# Copyright 2026 Marimo. All rights reserved.

"""Read the serializer fixtures with the same marimo version as the test kernel."""

import json
import sys
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory

from marimo._session.notebook.file_manager import AppFileManager

extension = Path(__file__).resolve().parents[1] / "extension"
sources = [
    *(extension / "tests/fixtures/notebooks").glob("*.txt"),
    *(extension / "tutorials").glob("*.py"),
]
inputs = {source.name: source.read_text(encoding="utf-8") for source in sorted(sources)}

# Compare all literal spellings in a single marimo save.
prefixes = ("", "u", "U", "r", "R", "f", "F", "fr", "Fr", "rf", "rF")
quotes = ("'", '"', "'''", '"""')
bodies = (
    "",
    "Hello 🍃",
    "   # Heading  ",
    r"first\nsecond",
    r"one\ttwo",
    r"\\path",
    "{{value}}",
    "{value}",
    r"hard break  \n  indented",
)
inputs["markdown_literals.py"] = "import marimo\napp = marimo.App()\n" + "".join(
    f"\n@app.cell\ndef _(mo):\n    mo.md({prefix}{quote}{body}{quote})\n"
    for prefix, quote, body in product(prefixes, quotes, bodies)
)

sessions = {}
with TemporaryDirectory() as directory:
    for name, text in inputs.items():
        path = Path(directory) / f"{Path(name).stem}.py"
        path.write_text(text, encoding="utf-8")
        session = AppFileManager(str(path))
        sessions[name] = {"source": text, "saved": session.to_code()}
json.dump(sessions, sys.stdout)
