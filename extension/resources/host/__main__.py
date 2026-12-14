# Copyright 2026 Marimo. All rights reserved.
# ruff: noqa: INP001 -- Python executes this directory as a script.

"""Run the host directory as a script in the notebook's Python environment.

The private package keeps names such as `child` available for imports
from the notebook's own directory.
"""

import json
import logging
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
        _fail(_tag="Missing")

    from packaging.version import Version

    # Older releases may lack modules imported by the host itself.
    if Version(marimo.__version__) < Version(sys.argv[2]):
        _fail(_tag="Outdated", version=marimo.__version__)

    # Importing marimo's server mounts the browser UI, which marimo-base
    # intentionally omits. VS Code only needs the API and virtual files.
    def _host_log(record: logging.LogRecord) -> bool:
        return not (
            record.module == "assets"
            and record.msg == "Static files not found, skipping mount"
        )

    logger = logging.getLogger("marimo")
    logger.addFilter(_host_log)
    try:
        from _marimo_vscode_host.child import main
    finally:
        logger.removeFilter(_host_log)

    main()
