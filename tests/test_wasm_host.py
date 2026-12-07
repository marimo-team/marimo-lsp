# Copyright 2026 Marimo. All rights reserved.

"""Drive the host as JavaScript does, with a real kernel in this Python."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest

from marimo_lsp.wasm import create_host

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from marimo_lsp.wasm.host import HostBridge

KERNEL_SCRIPT = (
    Path(__file__).parents[1] / "extension" / "resources" / "wasm" / "kernel.py"
)


class _Processes:
    """Spawn kernel bridges and deliver their bytes on the event loop."""

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._children: dict[str, subprocess.Popen[bytes]] = {}
        self.bridge: HostBridge | None = None

    def spawn(self, process_id: str, executable: str, working_directory: str) -> None:
        child = subprocess.Popen(  # noqa: S603
            [executable, str(KERNEL_SCRIPT)],
            cwd=working_directory,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        )
        self._children[process_id] = child

        def read() -> None:
            assert child.stdout is not None
            while chunk := os.read(child.stdout.fileno(), 65536):
                self._loop.call_soon_threadsafe(self._deliver, process_id, chunk)

        threading.Thread(target=read, daemon=True).start()

    def _deliver(self, process_id: str, chunk: bytes) -> None:
        assert self.bridge is not None
        self.bridge.handle_kernel_bytes(process_id, chunk)

    def write(self, process_id: str, chunk: bytes) -> None:
        stdin = self._children[process_id].stdin
        assert stdin is not None
        stdin.write(chunk)
        stdin.flush()

    def close(self, process_id: str) -> None:
        child = self._children.pop(process_id, None)
        if child is not None and child.stdin is not None:
            child.stdin.close()
            child.wait(timeout=10)


class _Documents:
    """Stand in for VS Code: apply each edit and mirror it back."""

    def __init__(self) -> None:
        self.bridge: HostBridge | None = None
        self.edits: list[dict[str, Any]] = []
        self.saves: list[str] = []

    async def apply_edit(
        self, notebook_id: str, notebook: str, request_id: str
    ) -> bool:
        assert self.bridge is not None
        self.edits.append(json.loads(notebook))
        self.bridge.replace(notebook_id, notebook, request_id)
        return True

    async def save(self, notebook_id: str) -> bool:
        self.saves.append(notebook_id)
        return True


class _Stream:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self._changed = asyncio.Event()

    def emit(self, raw: str) -> None:
        self.events.append(json.loads(raw))
        self._changed.set()

    async def until(
        self, predicate: Callable[[dict[str, Any]], bool], within: float = 60
    ) -> dict[str, Any]:
        async def wait() -> dict[str, Any]:
            seen = 0
            while True:
                for event in self.events[seen:]:
                    if predicate(event):
                        return event
                seen = len(self.events)
                self._changed.clear()
                await self._changed.wait()

        return await asyncio.wait_for(wait(), within)

    def of(self, kind: str) -> Iterator[dict[str, Any]]:
        return (e["data"][kind] for e in self.events if e["event"] == kind)


def _call(
    operation: str,
    notebook_id: str,
    key: str,
    body: dict[str, Any] | None = None,
    **params: str,
) -> str:
    call: dict[str, Any] = {
        "operation": operation,
        "params": {"notebook_id": notebook_id, **params},
        "headers": {"idempotency-key": key},
    }
    if body is not None:
        call["body"] = body
    return json.dumps(call)


async def _open(tmp_path: Path, cells: list[dict[str, str]]):
    processes = _Processes(asyncio.get_running_loop())
    documents = _Documents()
    bridge = create_host(processes, documents)
    processes.bridge = bridge
    documents.bridge = bridge
    notebook_id = await bridge.open_notebook(
        json.dumps(
            {
                "path": str(tmp_path / "notebook.py"),
                "name": "notebook.py",
                "contents": {"cells": cells, "app_config": {}},
            }
        )
    )
    stream = _Stream()
    opened = await bridge.subscribe(
        "s", notebook_id, None, None, None, stream.emit, None
    )
    assert json.loads(opened) == {"status": 200, "body": None}
    return bridge, documents, notebook_id, stream


@pytest.mark.asyncio
async def test_a_run_on_the_native_kernel_reaches_the_stream(tmp_path: Path) -> None:
    bridge, _documents, notebook_id, stream = await _open(
        tmp_path, [{"id": "c1", "code": "x = 41 + 1\nprint('hi')\nx"}]
    )
    try:
        bridge.set_environment(
            notebook_id,
            json.dumps(
                {"executable": sys.executable, "working_directory": str(tmp_path)}
            ),
        )
        started = json.loads(
            await bridge.call(_call("runtime.start", notebook_id, "start", {}))
        )
        assert started["status"] == 202
        await stream.until(
            lambda e: (
                e["event"] == "runtime"
                and e["data"]["runtime"]["state"]["status"] == "ready"
            )
        )

        ran = json.loads(
            await bridge.call(
                _call("runtime.run", notebook_id, "run", {"cells": [{"id": "c1"}]})
            )
        )
        assert ran["status"] == 202
        run_id = ran["body"]["id"]
        completed = await stream.until(
            lambda e: (
                e["event"] == "run"
                and e["data"]["run"]["id"] == run_id
                and e["data"]["run"]["state"]["status"] == "completed"
            )
        )

        assert completed["data"]["run"]["state"]["outcome"] == {"kind": "succeeded"}
        [execution] = [e for e in stream.of("execution") if e["run_id"] == run_id][-1:]
        assert execution["cell_id"] == "c1"
        assert execution["state"]["outcome"] == {"kind": "succeeded"}
        outputs = [
            o for o in stream.of("output") if o["execution_id"] == execution["id"]
        ]
        assert outputs[-1]["media"]["data"].find("42") != -1
        console = [
            c["content"]["text"]
            for c in stream.of("console")
            if c["execution_id"] == execution["id"]
        ]
        assert "".join(console) == "hi\n"

        stopped = json.loads(
            await bridge.call(_call("runtime.stop", notebook_id, "stop"))
        )
        assert stopped["status"] == 202
        await stream.until(
            lambda e: (
                e["event"] == "runtime"
                and e["data"]["runtime"]["state"]["status"] == "ended"
            )
        )
    finally:
        bridge.close()


@pytest.mark.asyncio
async def test_a_protocol_edit_goes_through_vs_code(tmp_path: Path) -> None:
    bridge, documents, notebook_id, stream = await _open(
        tmp_path, [{"id": "c1", "code": "x = 1"}]
    )
    try:
        reply = json.loads(
            await bridge.call(
                _call(
                    "notebook.edit",
                    notebook_id,
                    "edit",
                    {
                        "changes": [
                            {
                                "kind": "create_cell",
                                "cell": {"id": "c2", "code": "y = x"},
                            }
                        ]
                    },
                )
            )
        )

        assert reply["status"] == 200
        assert [[c["id"] for c in edit["cells"]] for edit in documents.edits] == [
            ["c1", "c2"]
        ]
        created = await stream.until(lambda e: e["event"] == "cell" and "id" in e)
        assert created["data"]["cell"]["id"] == "c2"
        assert created["data"]["request_id"] == "edit"
        assert reply["body"]["cells"]["c2"]["etag"] == created["data"]["cell"]["etag"]

        stale = json.loads(
            await bridge.call(
                _call(
                    "notebook.edit",
                    notebook_id,
                    "stale",
                    {
                        "changes": [
                            {
                                "kind": "replace_cell",
                                "base_etag": "0000000000000000",
                                "cell": {"id": "c1", "code": "x = 2"},
                            }
                        ]
                    },
                )
            )
        )
        assert stale["status"] == 412
        assert len(documents.edits) == 1
    finally:
        bridge.close()


@pytest.mark.asyncio
async def test_a_protocol_save_saves_through_vs_code(tmp_path: Path) -> None:
    bridge, documents, notebook_id, stream = await _open(
        tmp_path, [{"id": "c1", "code": "x = 1"}]
    )
    try:
        bridge.replace(
            notebook_id,
            json.dumps({"cells": [{"id": "c1", "code": "x = 2"}], "app_config": {}}),
        )
        [*_, document] = stream.of("document")
        assert document["saved_etag"] != document["etag"]

        saved = json.loads(
            await bridge.call(_call("notebook.save", notebook_id, "save", {}))
        )

        assert saved["status"] == 200
        assert documents.saves == [notebook_id]
        assert saved["body"]["document"]["saved_etag"] == document["etag"]
    finally:
        bridge.close()


@pytest.mark.asyncio
async def test_the_catalog_stream_lists_open_notebooks(tmp_path: Path) -> None:
    bridge, _documents, notebook_id, _stream = await _open(
        tmp_path, [{"id": "c1", "code": ""}]
    )
    try:
        catalog = _Stream()
        await bridge.subscribe("c", None, None, None, None, catalog.emit, None)

        assert [e["event"] for e in catalog.events] == [
            "host",
            "project",
            "notebook",
            "attachment",
            "ready",
        ]
        [notebook] = catalog.of("notebook")
        assert notebook["id"] == notebook_id
        assert notebook["path"] == str(tmp_path / "notebook.py")

        bridge.close_notebook(notebook_id)
        await catalog.until(lambda e: e["event"] == "notebook.removed")
    finally:
        bridge.close()
