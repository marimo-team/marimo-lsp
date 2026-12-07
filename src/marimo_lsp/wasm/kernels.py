# Copyright 2026 Marimo. All rights reserved.

"""Run native kernels in the selected Python from the Pyodide host.

JavaScript spawns `extension/resources/wasm/kernel.py` in the notebook's
selected Python and brokers its stdin and stdout as opaque bytes. That
script owns marimo IPC and ZeroMQ; this module speaks the framed protocol in
`protocol.py` to it.
"""

from __future__ import annotations

import asyncio
import typing
from uuid import uuid4

from marimo import _loggers
from marimo._messaging.types import KernelMessage

from marimo_lsp.wasm.protocol import (
    Close,
    Control,
    Decoder,
    Error,
    FromBridge,
    Interrupt,
    KernelLaunchArgs,
    Log,
    Operation,
    Ready,
    Start,
    ToBridge,
    encode,
)

if typing.TYPE_CHECKING:
    from collections.abc import Callable

    from marimo._runtime.commands import CommandMessage


LOGGER = _loggers.marimo_logger()


class KernelOpenError(RuntimeError):
    """A kernel failed before it became ready."""


class ProcessCallbacks(typing.Protocol):
    """Opaque native process support supplied by JavaScript."""

    def spawn(
        self,
        process_id: str,
        executable: str,
        working_directory: str,
    ) -> None:
        """Start a selected-Python kernel bridge."""
        ...

    def write(self, process_id: str, chunk: bytes) -> None:
        """Write opaque bytes to a kernel bridge."""
        ...

    def close(self, process_id: str) -> None:
        """Close a kernel bridge's input."""
        ...


class WasmKernel:
    """A native kernel reached through opaque process bytes."""

    def __init__(
        self,
        *,
        callbacks: ProcessCallbacks,
        process_id: str,
        receive: Callable[[KernelMessage], None],
        exited: Callable[[str], None],
        on_close: Callable[[], None],
    ) -> None:
        self._callbacks = callbacks
        self._process_id = process_id
        self._receive = receive
        self._exited = exited
        self._on_close = on_close
        self._decoder = Decoder(FromBridge)
        self._ready = asyncio.get_running_loop().create_future()
        self._closed = False
        self.marimo_version: str | None = None

    def accept(self, chunk: bytes) -> None:
        """Decode operations received from the kernel bridge."""
        if self._closed:
            return
        for message in self._decoder.feed(chunk):
            if isinstance(message, Ready):
                self.marimo_version = message.marimo_version
                if not self._ready.done():
                    self._ready.set_result(None)
            elif isinstance(message, Operation):
                self._receive(KernelMessage(bytes(message.message)))
            elif isinstance(message, Error):
                self._fail(message.message)
            elif isinstance(message, Log):
                LOGGER.info(message.message)

    def exited(
        self,
        code: int | None,
        signal: str | None,
        stderr: str | None,
    ) -> None:
        """Report an unexpected kernel bridge exit."""
        if not self._closed:
            message = (
                f"Kernel bridge exited unexpectedly (code={code}, signal={signal})"
            )
            if stderr:
                message = f"{message}\nBridge stderr:\n{stderr}"
            self._fail(message, close_process=False)

    async def wait_ready(self) -> None:
        """Wait until the kernel bridge reports readiness."""
        await self._ready

    def abort(self) -> None:
        """Release a kernel bridge that failed before readiness."""
        self._release(close_process=True)

    def _fail(self, error: str, *, close_process: bool = True) -> None:
        if not self._ready.done():
            self._ready.set_exception(KernelOpenError(error))
        elif not self._closed:
            self._exited(error)
        self._release(close_process=close_process)

    def _release(
        self,
        *,
        close_process: bool,
        request_close: bool = False,
    ) -> None:
        """Release the bridge exactly once, even when a close write fails."""
        if self._closed:
            return
        self._closed = True
        try:
            if request_close:
                self._write(Close())
        finally:
            try:
                if close_process:
                    self._callbacks.close(self._process_id)
            finally:
                self._on_close()

    def _write(self, message: ToBridge) -> None:
        self._callbacks.write(self._process_id, encode(message))

    def send(self, request: CommandMessage) -> None:
        """Send a command to the kernel."""
        self._write(Control(request=request))

    def interrupt(self) -> None:
        """Interrupt the kernel."""
        self._write(Interrupt())

    def close(self) -> None:
        """Close the kernel bridge."""
        self._release(close_process=True, request_close=True)


class WasmKernels:
    """Launch native kernels and route their process bytes."""

    def __init__(self, callbacks: ProcessCallbacks) -> None:
        self._callbacks = callbacks
        self._kernels: dict[str, WasmKernel] = {}

    async def launch(
        self,
        *,
        executable: str,
        working_directory: str,
        kernel_args: KernelLaunchArgs,
        receive: Callable[[KernelMessage], None],
        exited: Callable[[str], None],
    ) -> WasmKernel:
        """Spawn a kernel bridge and wait until its kernel is ready.

        `receive` gets each kernel message. `exited` gets the reason when a
        ready kernel exits without being closed.
        """
        process_id = str(uuid4())

        def forget() -> None:
            self._kernels.pop(process_id, None)

        kernel = WasmKernel(
            callbacks=self._callbacks,
            process_id=process_id,
            receive=receive,
            exited=exited,
            on_close=forget,
        )
        self._kernels[process_id] = kernel
        try:
            self._callbacks.spawn(process_id, executable, working_directory)
            self._callbacks.write(
                process_id,
                encode(
                    Start(
                        working_directory=working_directory,
                        kernel_args=kernel_args,
                    )
                ),
            )
            await kernel.wait_ready()
        except BaseException:
            kernel.abort()
            raise
        return kernel

    def accept(self, process_id: str, chunk: bytes) -> None:
        """Deliver opaque stdout bytes to their kernel."""
        kernel = self._kernels.get(process_id)
        if kernel is not None:
            kernel.accept(chunk)

    def exited(
        self,
        process_id: str,
        code: int | None,
        signal: str | None,
        stderr: str | None,
    ) -> None:
        """Report a kernel bridge exit to its kernel."""
        kernel = self._kernels.get(process_id)
        if kernel is not None:
            kernel.exited(code, signal, stderr)

    def close_all(self) -> None:
        """Close every tracked kernel bridge."""
        for kernel in tuple(self._kernels.values()):
            try:
                kernel.close()
            except Exception:
                LOGGER.exception("Error closing kernel bridge")
        self._kernels.clear()
