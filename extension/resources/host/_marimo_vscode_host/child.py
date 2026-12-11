# Copyright 2026 Marimo. All rights reserved.

"""Serve one notebook on authenticated loopback HTTP for the lifetime of VS Code."""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import socket
import sys
import threading
from pathlib import Path

import marimo
import uvicorn

from .host_app import create_host_app


def main() -> None:
    """Report the private listener on stdout and stop when the parent closes stdin."""
    token = secrets.token_urlsafe(32)
    # Keep the startup record on its own pipe. Notebook code and subprocesses
    # can write to stdout after the extension has finished reading that record.
    with socket.socket() as listener, os.fdopen(os.dup(1), "w") as ready:
        os.dup2(2, 1)
        sys.stdout = sys.stderr
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        app = create_host_app(str(Path(sys.argv[1]).resolve()), port=port, token=token)

        class NotebookServer(uvicorn.Server):
            async def startup(self, sockets: list[socket.socket] | None = None) -> None:
                await super().startup(sockets=sockets)
                if self.started:
                    record = {
                        "_tag": "Success",
                        "port": port,
                        "token": token,
                        "notebook_id": app.state.notebook_id,
                        "version": marimo.__version__,
                    }
                    print(json.dumps(record), file=ready, flush=True)

        server = NotebookServer(
            uvicorn.Config(
                app,
                host="127.0.0.1",
                port=port,
                proxy_headers=False,
                access_log=False,
                log_level="warning",
                timeout_graceful_shutdown=2,
            )
        )
        app.state.server = server

        # Only this host should read the parent's pipe. A Windows kernel can
        # block during Python startup if it inherits stdin with a read pending.
        parent = os.fdopen(os.dup(0), "rb", buffering=0)
        with Path(os.devnull).open("rb") as devnull:
            os.dup2(devnull.fileno(), 0)

        def stop_on_eof() -> None:
            with parent:
                parent.read(1)
            server.should_exit = True

        threading.Thread(target=stop_on_eof, daemon=True).start()
        # Marimo reads kernel messages with add_reader, including on Windows.
        with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
            runner.run(server.serve(sockets=[listener]))
