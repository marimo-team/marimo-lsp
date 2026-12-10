# Copyright 2026 Marimo. All rights reserved.
"""Share one local host between the editor processes viewing a notebook."""

from __future__ import annotations

import contextlib
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from multiprocessing import AuthenticationError
from multiprocessing.connection import Client, Connection, Listener
from pathlib import Path

_RECORD = "active.json"


def _serve(directory: Path, target: str, notebook: str) -> None:
    # The OS releases the SQLite lock even after a crash. Concurrent starters
    # elect one owner before importing marimo or allocating a kernel.
    with contextlib.closing(sqlite3.connect(directory / "owner", timeout=0)) as owner:
        try:
            owner.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode == sqlite3.SQLITE_BUSY:
                return
            raise
        record = directory / _RECORD
        record.unlink(missing_ok=True)
        try:
            _serve_owner(record, target, notebook)
        finally:
            record.unlink(missing_ok=True)


class _Leases:
    def __init__(self) -> None:
        self.stopping = threading.Event()
        self.lock = threading.Lock()
        self.clients: set[Connection] = set()

    def stop_if_unused(self) -> None:
        with self.lock:
            if not self.clients:
                self.stopping.set()

    def _replace(self) -> None:
        with self.lock:
            self.stopping.set()
            # Clients release their HTTP streams before the server drains them.
            for client in self.clients:
                with contextlib.suppress(OSError):
                    client.send_bytes(b"closing")

    def hold(self, connection: Connection, ready: bytes) -> None:
        with connection:
            try:
                with self.lock:
                    if self.stopping.is_set():
                        return
                    connection.send_bytes(ready)
                    self.clients.add(connection)
                try:
                    if connection.recv_bytes(16) == b"replace":
                        self._replace()
                finally:
                    with self.lock:
                        self.clients.remove(connection)
                        if not self.clients:
                            self.stopping.set()
            except (EOFError, OSError):
                pass


def _serve_owner(record: Path, target: str, notebook: str) -> None:
    from .child import serve  # noqa: PLC0415 -- import marimo only in the elected host

    key = secrets.token_bytes(32)
    leases = _Leases()
    with Listener(
        family="AF_PIPE" if os.name == "nt" else "AF_UNIX", backlog=32, authkey=key
    ) as listener:

        def publish(info: dict[str, object]) -> None:
            ready = json.dumps(info).encode()

            def accept() -> None:
                while not leases.stopping.is_set():
                    try:
                        connection = listener.accept()
                    except (AuthenticationError, ConnectionError, EOFError):
                        continue
                    threading.Thread(
                        target=leases.hold, args=(connection, ready), daemon=True
                    ).start()

            threading.Thread(target=accept, daemon=True).start()
            with tempfile.NamedTemporaryFile(
                dir=record.parent, delete=False, mode="w"
            ) as tmp:
                json.dump(
                    {"address": listener.address, "key": key.hex(), "target": target},
                    tmp,
                )
            Path(tmp.name).replace(record)

            # The requesting window may close before it receives the startup record.
            timer = threading.Timer(15, leases.stop_if_unused)
            timer.daemon = True
            timer.start()

        serve(notebook, publish, leases.stopping)


def _attach(record: Path, target: str, *, replace: bool) -> Connection | None:
    try:
        info = json.loads(record.read_bytes())
        if info["target"] != target and not replace:
            return None
        connection = Client(info["address"], authkey=bytes.fromhex(info["key"]))
    except (FileNotFoundError, ConnectionError, EOFError, AuthenticationError):
        return None
    try:
        ready = connection.recv_bytes()
        if info["target"] == target:
            print(ready.decode(), flush=True)  # noqa: T201 -- one private startup record
            return connection
        connection.send_bytes(b"replace")
    except (EOFError, ConnectionError):
        pass
    except BaseException:
        connection.close()
        raise
    connection.close()
    return None


def main() -> None:
    """Hold a lease until either the editor or the shared host disconnects."""
    notebook, location, target, mode = sys.argv[1:]
    directory = Path(location)
    if mode == "serve":
        _serve(directory, target, notebook)
        return
    starting = mode == "start"
    if starting:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    candidate: subprocess.Popen[bytes] | None = None
    while True:
        connection = _attach(directory / _RECORD, target, replace=starting)
        if connection is not None:
            break
        if not starting:
            return
        if candidate is None or candidate.poll() == 0:
            candidate = subprocess.Popen(  # noqa: S603 -- relaunch this trusted entry point
                [sys.executable, sys.argv[0], notebook, location, target, "serve"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                start_new_session=os.name == "posix",
                creationflags=subprocess.DETACHED_PROCESS if os.name == "nt" else 0,
            )
        elif candidate.returncode is not None:
            msg = "The notebook host failed during startup"
            raise RuntimeError(msg)
        time.sleep(0.1)

    done = threading.Event()

    def parent_closed() -> None:
        os.read(0, 1)
        done.set()

    threading.Thread(target=parent_closed, daemon=True).start()
    def host_closed() -> None:
        with contextlib.suppress(EOFError, OSError):
            connection.recv_bytes()
        done.set()

    threading.Thread(target=host_closed, daemon=True).start()
    with connection:
        done.wait()
