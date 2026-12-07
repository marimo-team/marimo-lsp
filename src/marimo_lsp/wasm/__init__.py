# Copyright 2026 Marimo. All rights reserved.

"""The extension's marimo host, imported by JavaScript inside Pyodide."""

from __future__ import annotations

from marimo_lsp.wasm.codec import decode, encode
from marimo_lsp.wasm.host import DocumentCallbacks, HostBridge
from marimo_lsp.wasm.kernels import ProcessCallbacks, WasmKernels

__all__ = ["create_host", "decode", "encode"]


def create_host(
    processes: ProcessCallbacks,
    documents: DocumentCallbacks,
    name: str = "VS Code",
) -> HostBridge:
    """Create the host JavaScript serves, with its process and document callbacks."""
    return HostBridge(WasmKernels(processes), documents, name=name)
