# Copyright 2026 Marimo. All rights reserved.
# ruff: noqa: INP001 -- Python executes this directory as a script.

"""Run the host directory as a script in the notebook's Python environment.

The private package keeps names such as `child` available for imports
from the notebook's own directory.
"""

if __name__ == "__main__":
    from _marimo_vscode_host.attachment import main

    main()
