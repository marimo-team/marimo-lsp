# Copyright 2026 Marimo. All rights reserved.

"""Check the HTTP listener as a client that did not launch the notebook."""

import asyncio
import json
import os
import sys
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path

import marimo
import pytest
from marimo._server.host import HOST_API_PATH

HOST = Path(__file__).resolve().parents[1] / "extension" / "resources" / "host"


def test_private_host_requires_authentication(
    tmp_path: Path, capfd: pytest.CaptureFixture[str]
) -> None:
    notebook = tmp_path / "example.py"
    notebook.write_text("import marimo\napp = marimo.App()\n", encoding="utf-8")

    async def check() -> None:
        child = await asyncio.create_subprocess_exec(
            sys.executable,
            str(HOST),
            str(notebook),
            marimo.__version__,
            cwd=tmp_path,
            env={
                **os.environ,
                "XDG_STATE_HOME": str(tmp_path),
                "XDG_CONFIG_HOME": str(tmp_path),
                "XDG_CACHE_HOME": str(tmp_path),
                **({"USERPROFILE": str(tmp_path)} if sys.platform == "win32" else {}),
            },
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
        )
        assert child.stdin is not None
        assert child.stdout is not None
        try:
            listener = json.loads(await asyncio.wait_for(child.stdout.readline(), 30))
            with closing(
                HTTPConnection("127.0.0.1", listener["port"], timeout=5)
            ) as conn:
                conn.request("GET", f"{HOST_API_PATH}/events")
                response = conn.getresponse()
                assert response.status == 401
                response.read()
                conn.request("GET", "/")
                response = conn.getresponse()
                assert response.status in {302, 303, 307}
                assert "login" in (response.getheader("Location") or "")
        finally:
            child.stdin.close()
            try:
                await asyncio.wait_for(child.wait(), 10)
            except TimeoutError:
                child.kill()
                await child.wait()
                raise
        assert child.returncode == 0

    # The test parent needs subprocess support on Windows. Marimo selects a
    # different loop for watching kernel sockets in the child.
    asyncio.run(check(), loop_factory=asyncio.EventLoop)
    assert "Static files not found, skipping mount" not in capfd.readouterr().err
