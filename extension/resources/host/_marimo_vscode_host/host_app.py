# Copyright 2026 Marimo. All rights reserved.

"""Build marimo's edit app for a notebook whose file VS Code owns.

The app's lifespan owns the session bridge and shuts down any running
sessions when the extension closes the host.
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import TYPE_CHECKING

from marimo._config.manager import get_default_config_manager
from marimo._core.executions import Executions
from marimo._server.config import StarletteServerStateInit
from marimo._server.host.bridge import SessionBridge
from marimo._server.host.context import HostContext
from marimo._server.lsp import NoopLspServer
from marimo._server.main import create_starlette_app
from marimo._server.models.home import MarimoFile
from marimo._server.session_manager import SessionManager
from marimo._server.tokens import AuthToken
from marimo._server.workspace import SingleFileWorkspace
from marimo._session.consumer import SessionConsumer
from marimo._session.model import ConnectionState, SessionMode
from marimo._session.notebook import AppFileManager
from marimo._types.ids import ConsumerId, SessionId
from marimo._utils.marimo_path import MarimoPath

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Sequence
    from pathlib import Path

    from marimo._ast.app import InternalApp
    from marimo._ast.cell_manager import CellManager
    from marimo._core.document import DocumentCell
    from marimo._core.protocol import NotebookId
    from marimo._messaging.types import KernelMessage
    from marimo._server.app_defaults import AppDefaults
    from marimo._session.events import SessionEventBus
    from marimo._session.session import Session
    from starlette.applications import Starlette


class _EditorBridge(SessionBridge):
    """Use the adopted session as the sole source of the host document."""

    async def on_session_created(self, session: Session) -> None:
        # The first session already has the editor consumer. When the kernel
        # restarts, marimo creates a new session without it, so attach it here.
        if self._manager.get_session(SessionId("vscode")) is not session:
            session.connect_consumer(_EditorConsumer(), main=False)
        await super().on_session_created(session)

    async def _load(self, file: Path) -> None:
        # The usual bridge parses the file even with a session, for its saved etag.
        del file

    async def _restore(
        self, file: Path | None, cells: Sequence[DocumentCell]
    ) -> Executions:
        del file, cells
        return Executions()

    async def _rebaseline(self, notebook_id: NotebookId) -> None:
        # Stopping the kernel does not transfer ownership of the file to marimo.
        del notebook_id


class _EditorFileManager(AppFileManager):
    """Keep the notebook's path available for execution while VS Code handles saves."""

    def _load_app(
        self, path: str | None, previous: CellManager | None = None
    ) -> InternalApp:
        del path, previous
        return super()._load_app(None)

    def capture_autosave_target(self) -> tuple[None, int]:
        """Tell marimo to skip the background save after a code-mode edit."""
        return None, 0


class _EditorWorkspace(SingleFileWorkspace):
    """Open each session with the file manager that defers code-mode saves to VS Code."""

    def load(self, key: str, defaults: AppDefaults | None = None) -> _EditorFileManager:
        """Resolve the notebook using the single-file workspace's path rules."""
        return _EditorFileManager(self.resolve(key), defaults=defaults)


class _EditorConsumer(SessionConsumer):
    """Keep the session attached while the extension reads the host event stream."""

    @property
    def consumer_id(self) -> ConsumerId:
        return ConsumerId("vscode")

    def connection_state(self) -> ConnectionState:
        return ConnectionState.OPEN

    def on_attach(self, session: Session, event_bus: SessionEventBus) -> None:
        pass

    def on_detach(self) -> None:
        pass

    def notify(self, notification: KernelMessage) -> None:
        pass


def create_host_app(notebook_path: str, *, port: int, token: str) -> Starlette:
    """Return marimo's edit-mode app for one notebook file.

    Keep the app's lifespan open while serving requests. The host API authenticates
    its client with the bearer token for this loopback listener.
    """
    notebook = MarimoPath(notebook_path)
    config_manager = get_default_config_manager(current_path=notebook_path)
    session_manager = SessionManager(
        workspace=_EditorWorkspace(
            MarimoFile(
                name=notebook.relative_name,
                path=notebook.absolute_name,
                last_modified=notebook.last_modified,
            )
        ),
        mode=SessionMode.EDIT,
        quiet=True,
        include_code=True,
        ttl_seconds=None,
        lsp_server=NoopLspServer(),
        config_manager=config_manager,
        cli_args={},
        argv=[],
        auth_token=AuthToken(token),
        redirect_console_to_browser=True,
        watch=False,
    )

    @contextlib.asynccontextmanager
    async def lifespan(app: Starlette) -> AsyncGenerator[None, None]:
        """Keep the notebook session and editor bridge open while the app serves requests."""
        bridge = _EditorBridge(session_manager, config_manager)
        await bridge.open()
        context = HostContext(bridge=bridge, token=token, port=port)
        app.state.host_context = context
        receipt_expiry = asyncio.create_task(_expire_receipts(context))
        try:
            session = await session_manager.create_session(
                SessionId("vscode"),
                _EditorConsumer(),
                {},
                notebook_path,
                auto_instantiate=False,
                main=False,
            )
            adopted = await bridge.adopt(session)
            if adopted is None:
                msg = "The host did not open the notebook."
                raise RuntimeError(msg)
            app.state.notebook_id = adopted.id
            yield
        finally:
            receipt_expiry.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await receipt_expiry
            bridge.close()
            app.state.host_context = None
            await session_manager.shutdown()

    app = create_starlette_app(
        base_url="",
        lifespan=lifespan,
        enable_auth=True,
        skew_protection=False,
    )
    StarletteServerStateInit(
        port=port,
        host="127.0.0.1",
        base_url="",
        asset_url=None,
        headless=True,
        quiet=True,
        session_manager=session_manager,
        config_manager=config_manager,
        remote_url=None,
        mcp_server_enabled=False,
        skew_protection=False,
        enable_auth=True,
        startup_tip=None,
    ).apply(app.state)
    return app


async def _expire_receipts(context: HostContext) -> None:
    """Discard expired mutation replies and scratch results on marimo's usual schedule."""
    while True:
        await asyncio.sleep(1)
        context.mutations.expire()
