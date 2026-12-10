# Copyright 2026 Marimo. All rights reserved.
"""Serve one notebook on authenticated loopback HTTP while editors are attached."""

from __future__ import annotations

import asyncio
import secrets
import socket
from pathlib import Path
from typing import TYPE_CHECKING

import marimo
import uvicorn

from .host_app import create_host_app

if TYPE_CHECKING:
    import threading
    from collections.abc import Callable


def serve(
    notebook: str, ready: Callable[[dict[str, object]], None], stopping: threading.Event
) -> None:
    """Publish a ready listener and shut down when the last editor disconnects."""
    token = secrets.token_urlsafe(32)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        app = create_host_app(str(Path(notebook).resolve()), port=port, token=token)

        class NotebookServer(uvicorn.Server):
            async def startup(self, sockets: list[socket.socket] | None = None) -> None:
                await super().startup(sockets=sockets)
                if self.started:
                    ready(
                        {
                            "port": port,
                            "token": token,
                            "marimo_version": marimo.__version__,
                        }
                    )

            async def on_tick(self, counter: int) -> bool:
                return stopping.is_set() or await super().on_tick(counter)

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
        with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
            runner.run(server.serve(sockets=[listener]))
