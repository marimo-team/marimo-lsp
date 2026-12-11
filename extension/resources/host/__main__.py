# Copyright 2026 Marimo. All rights reserved.
# ruff: noqa: INP001 -- Python executes this directory as a script.

"""Run the host directory as a script in the notebook's Python environment.

The private package keeps names such as `child` available for imports
from the notebook's own directory.
"""

import json
import sys
from typing import NoReturn


def _fail(**record: str) -> NoReturn:
    """Write a startup error for the extension and stop before opening a listener."""
    sys.stdout.write(json.dumps(record) + "\n")
    sys.exit(1)


if __name__ == "__main__":
    try:
        import marimo
    except ModuleNotFoundError as exc:
        if exc.name != "marimo":
            raise
        _fail(error="missing_marimo")

    from packaging.version import Version

    # Older releases may lack modules imported by the host itself.
    if Version(marimo.__version__) < Version(sys.argv[2]):
        _fail(error="outdated_marimo", marimo_version=marimo.__version__)

    from _marimo_vscode_host.child import main

    main()
