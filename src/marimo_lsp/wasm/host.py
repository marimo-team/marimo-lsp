# Copyright 2026 Marimo. All rights reserved.

"""The extension's marimo host: one `Host` per window, run in Pyodide.

Ported from `marimo._pyodide.notebook`. The worker's kernel shares its
thread; this host's kernels run natively in the notebook's selected Python
through `kernels.py`, so the backend borrows its run and interrupt policy
from `marimo._server.host.backend.SessionBackend`.

VS Code owns each notebook's document. The host document mirrors it:
the extension calls `replace` with the whole document whenever VS Code's
changes. A protocol edit is checked against the mirror, applied to VS Code
through `documents.apply_edit`, and published when that edit's change
reaches the mirror. A protocol save asks VS Code to save.

Runs, executions, and outputs belong to the host and reach VS Code only on
the notebook stream, which the extension reads like any other client.

Not here yet: input prompts, UI element values, debugging, saved session
outputs, and documents the host owns itself.
"""

from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol
from uuid import uuid4

import msgspec
from marimo import _loggers
from marimo._ast.app_config import _AppConfig
from marimo._ast.cell import CellConfig
from marimo._config.config import DEFAULT_CONFIG
from marimo._config.settings import GLOBAL_SETTINGS
from marimo._core import backend as be
from marimo._core import protocol
from marimo._core.document import Document, DocumentCell, Stale
from marimo._core.errors import (
    Conflict,
    HostError,
    Invalid,
    NotFound,
    PreconditionFailed,
    Unsupported,
)
from marimo._core.executions import Executions
from marimo._core.handlers import Context, HostHandlers, NotebookHandlers, dispatch
from marimo._core.host import Host
from marimo._core.ids import mint
from marimo._core.notebook import Notebook
from marimo._core.operations import Mutations, problem
from marimo._core.result import Ok, Result
from marimo._messaging.notebook import NotebookDocument
from marimo._messaging.notebook.outputs import scratchpad_snapshot
from marimo._messaging.notification import VariableValuesNotification
from marimo._messaging.serde import deserialize_kernel_message
from marimo._runtime.commands import (
    AppMetadata,
    CancelRunCommand,
    CreateNotebookCommand,
    ExecuteCellCommand,
    ExecuteCellsCommand,
    ExecuteScratchpadCommand,
    UpdateUIElementCommand,
)
from marimo._server.host import document as documents
from marimo._server.host.events import serialize_event
from marimo._server.host.handover import Handover, Turn
from marimo._server.host.translate import (
    RunTranslator,
    RunTranslators,
    variable_messages,
)
from marimo._session.state.session_view import SessionView
from marimo._types.ids import CellId_t

from marimo_lsp.wasm.codec import Cell, to_notebook_cell
from marimo_lsp.wasm.protocol import KernelLaunchArgs

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping, Sequence

    from marimo._core.stream import RoutedEvent, Sink
    from marimo._messaging.types import KernelMessage
    from marimo._runtime.commands import CommandMessage

    from marimo_lsp.wasm.kernels import WasmKernel, WasmKernels


LOGGER = _loggers.marimo_logger()

OPERATIONS = (
    "notebook.edit",
    "notebook.save",
    "runtime.start",
    "runtime.stop",
    "runtime.restart",
    "runtime.run",
    "runtime.execute",
    "runtime.interrupt",
    "runtime.cancel",
)
"""The operations this host offers. Input replies come with prompts."""


class DocumentCallbacks(Protocol):
    """The VS Code document operations JavaScript supplies.

    Each resolves once VS Code has applied the operation, and to whether
    it did.
    """

    def apply_edit(
        self, notebook_id: str, notebook: str, request_id: str
    ) -> Awaitable[bool]:
        """Make the VS Code document hold `notebook`, the mirror's next state.

        JavaScript calls `replace` with `request_id` once VS Code has the
        edit, so its events carry the request's key.
        """
        ...

    def save(self, notebook_id: str) -> Awaitable[bool]:
        """Save the VS Code document."""
        ...


class Contents(msgspec.Struct, frozen=True):
    """A VS Code document's cells and app config, as `replace` takes them."""

    cells: list[Cell]
    app_config: dict[str, Any] = msgspec.field(default_factory=dict)


class OpenRequest(msgspec.Struct, frozen=True):
    """A VS Code document to open as a notebook."""

    path: str | None
    name: str
    contents: Contents


class Environment(msgspec.Struct, frozen=True):
    """Where a notebook's kernel runs."""

    executable: str
    working_directory: str


@dataclass
class _Preparing:
    """A run handed over that the kernel does not have yet."""

    translator: RunTranslator
    turn: Turn
    task: asyncio.Task[None]


@dataclass
class _Entry:
    """A notebook the extension opened, and what its kernel needs."""

    id: protocol.NotebookId
    path: str | None
    initial: Contents | None
    editor: NotebookDocument
    """The cells as the kernel was last told of them."""
    environment: Environment | None = None
    backend: NativeBackend | None = None
    attachments: dict[str, str] = field(default_factory=dict)
    """Notebook-stream subscriptions and their attachment ids."""


class NativeBackend:
    """Run a notebook on a kernel in its selected Python.

    Commands return at once and report through `observe`, as the core
    `Backend` protocol asks. Runs reach the kernel in acceptance order
    through a `Handover`; a scratch run also holds the scratchpad until it
    completes, so the next one snapshots the outputs it leaves.
    """

    def __init__(
        self,
        kernels: WasmKernels,
        entry: _Entry,
        observe: Callable[[be.Message], None],
        cell_order: Callable[[], Sequence[str]],
    ) -> None:
        self._kernels = kernels
        self._entry = entry
        self._observe = observe
        self._cell_order = cell_order
        self._translators = RunTranslators(cell_order)
        self._handover = Handover()
        self._preparing: dict[protocol.RunId, _Preparing] = {}
        self._interrupt_requested: set[protocol.RunId] = set()
        """Runs cancelled while queued in the kernel, to interrupt if they start."""
        self._scratchpad = asyncio.Lock()
        self._scratch_run: protocol.RunId | None = None
        self._runtime_id: protocol.RuntimeId | None = None
        self._launch: asyncio.Task[None] | None = None
        self._kernel: WasmKernel | None = None
        self._view = SessionView()
        self._instantiated = False
        self.document: Callable[[], Document] | None = None
        """The notebook's current document, set once the notebook exists."""

    @property
    def instantiated(self) -> bool:
        """Whether the kernel has the notebook's cells."""
        return self._kernel is not None and self._instantiated

    # Runtime

    def start(self, runtime_id: protocol.RuntimeId) -> None:
        """Launch a kernel and report `Starting`, then `Running` or `Exited`."""
        self._runtime_id = runtime_id
        self._launch = asyncio.get_running_loop().create_task(
            self._start(runtime_id), name=f"host.start.{runtime_id}"
        )

    async def _start(self, runtime_id: protocol.RuntimeId) -> None:
        environment = self._entry.environment
        if environment is None:
            self._observe(be.Exited(runtime_id, "No Python environment is selected."))
            return
        self._observe(be.Starting(runtime_id, "Starting the kernel"))
        try:
            kernel = await self._kernels.launch(
                executable=environment.executable,
                working_directory=environment.working_directory,
                kernel_args=self._kernel_args(),
                receive=self._notify,
                exited=lambda reason: self._kernel_exited(runtime_id, reason),
            )
        except asyncio.CancelledError:
            return
        except Exception as e:
            LOGGER.warning("Kernel failed to start", exc_info=True)
            if self._runtime_id == runtime_id:
                self._runtime_id = None
                self._observe(be.Exited(runtime_id, str(e) or type(e).__name__))
            return
        finally:
            self._launch = None
        if self._runtime_id != runtime_id:
            kernel.close()
            return
        self._kernel = kernel
        self._instantiated = False
        self._view = SessionView()
        self._observe(be.Running(runtime_id, kernel.marimo_version))

    def _kernel_args(self) -> KernelLaunchArgs:
        document = self.document() if self.document is not None else None
        cells = list(document) if document is not None else []
        app_config = dict(document.app_config) if document is not None else {}
        return KernelLaunchArgs(
            configs={
                CellId_t(cell.id): CellConfig.from_dict(
                    msgspec.structs.asdict(cell.config)
                )
                for cell in cells
            },
            app_metadata=AppMetadata(
                query_params={},
                filename=self._entry.path,
                cli_args={},
                argv=None,
                app_config=_AppConfig.from_untrusted_dict(app_config, silent=True),
            ),
            user_config=msgspec.to_builtins(DEFAULT_CONFIG),
            log_level=GLOBAL_SETTINGS.LOG_LEVEL,
            profile_path=None,
        )

    def stop(self, runtime_id: protocol.RuntimeId) -> None:
        """Close the kernel and report `Stopped`."""
        if runtime_id != self._runtime_id:
            return
        self._release()
        # Report after the command that stopped it returns, as a kernel does.
        asyncio.get_running_loop().call_soon(self._observe, be.Stopped(runtime_id))

    def _kernel_exited(self, runtime_id: protocol.RuntimeId, reason: str) -> None:
        if runtime_id != self._runtime_id:
            return
        self._kernel = None
        self._release()
        self._observe(be.Exited(runtime_id, reason))

    def _release(self) -> None:
        """Close the kernel and drop the work it had."""
        self._runtime_id = None
        if self._launch is not None:
            self._launch.cancel()
            self._launch = None
        kernel, self._kernel = self._kernel, None
        if kernel is not None:
            kernel.close()
        for preparing in list(self._preparing.values()):
            preparing.task.cancel()
        self._translators.clear()
        self._interrupt_requested.clear()

    def close(self) -> None:
        """Close the kernel without reporting, as the notebook goes."""
        self._release()

    # Runs

    def run(
        self,
        run_id: protocol.RunId,
        code: str,
        *,
        request: be.RequestInfo | None,
        allow_input: bool = False,
    ) -> None:
        """Evaluate scratch code with the notebook's values."""
        del request  # Runs arrive from the extension's own HTTP handlers.

        def build() -> CommandMessage:
            cells, outputs = scratchpad_snapshot(self._entry.editor, self._view)
            return ExecuteScratchpadCommand(
                code=code,
                request=None,
                notebook_cells=cells,
                cell_outputs=outputs,
                run_id=run_id,
                allow_stdin=allow_input,
            )

        assert self.document is not None
        self._prepare(
            RunTranslator(run_id, self._cell_order),
            self.document(),
            build,
            scratchpad=True,
        )

    def run_cells(
        self,
        run_id: protocol.RunId,
        document: Document,
        cell_ids: Sequence[protocol.CellId],
        *,
        request: be.RequestInfo | None,
        allow_input: bool = False,
    ) -> None:
        """Run cells of `document`, as the kernel's execution settings say."""
        del request  # Runs arrive from the extension's own HTTP handlers.

        def build() -> CommandMessage:
            cells = _execution_requests(document)
            return ExecuteCellsCommand(
                execution_requests=[cells[cell_id] for cell_id in cell_ids],
                request=None,
                run_id=run_id,
                allow_stdin=allow_input,
            )

        self._prepare(RunTranslator(run_id, self._cell_order), document, build)

    def _prepare(
        self,
        translator: RunTranslator,
        document: Document,
        build: Callable[[], CommandMessage],
        *,
        scratchpad: bool = False,
    ) -> None:
        """Send the command in turn, registering the cells first if needed."""
        turn = self._handover.take()

        async def submit() -> None:
            await turn.wait()
            if scratchpad:
                await self._scratchpad.acquire()
                self._scratch_run = translator.run_id
            kernel = self._kernel
            if kernel is None:
                msg = "The kernel has stopped"
                raise Conflict(msg)
            if not self._instantiated:
                kernel.send(
                    CreateNotebookCommand(
                        execution_requests=tuple(
                            _execution_requests(document).values()
                        ),
                        cell_ids=(),
                        set_ui_element_value_request=UpdateUIElementCommand(
                            object_ids=[], values=[], token=str(uuid4())
                        ),
                        auto_run=False,
                    )
                )
                self._instantiated = True
            self._translators.add(translator)
            kernel.send(build())
            self._preparing.pop(translator.run_id, None)
            self._handover.finish(turn)

        task = asyncio.get_running_loop().create_task(
            submit(), name=f"host.run.{translator.run_id}"
        )
        preparing = _Preparing(translator, turn, task)
        self._preparing[translator.run_id] = preparing
        task.add_done_callback(lambda task: self._settle(preparing, task))

    def _settle(self, preparing: _Preparing, task: asyncio.Task[None]) -> None:
        """End a run whose preparation was cancelled or failed."""
        if self._preparing.get(preparing.translator.run_id) is preparing:
            del self._preparing[preparing.translator.run_id]
        self._handover.finish(preparing.turn)
        if task.cancelled():
            preparing.translator.interrupted = True
            self._finish(preparing.translator)
            return
        exception = task.exception()
        if exception is None:
            return
        LOGGER.error("Run failed in the host: %s", exception)
        self._finish(
            preparing.translator,
            error=protocol.Error(
                kind="internal",
                name=None,
                message=str(exception) or type(exception).__name__,
                traceback=None,
                source="marimo",
                severity="error",
                range=None,
                related=(),
            ),
        )

    def _finish(
        self, translator: RunTranslator, *, error: protocol.Error | None = None
    ) -> None:
        if self._scratch_run == translator.run_id:
            self._scratch_run = None
            self._scratchpad.release()
        self._interrupt_requested.discard(translator.run_id)
        for message in translator.finish(error=error):
            self._observe(message)

    def cancel(self, run_id: protocol.RunId) -> None:
        """End a run; one the kernel started is interrupted."""
        preparing = self._preparing.get(run_id)
        if preparing is not None:
            preparing.task.cancel()
            return
        translator = self._translators.get(run_id)
        kernel = self._kernel
        if translator is None or translator.completed or kernel is None:
            return
        if translator.started:
            kernel.interrupt()
        else:
            # The kernel drops a queued run when the cancellation reaches it.
            # One that started first is interrupted on its next report.
            self._interrupt_requested.add(run_id)
            kernel.send(CancelRunCommand(run_id=run_id))

    def interrupt(self) -> None:
        """Interrupt the kernel's work and end the runs it has not started."""
        for run_id, preparing in list(self._preparing.items()):
            if not preparing.translator.started:
                self.cancel(run_id)
        # The kernel ignores the signal while idle, so it interrupts the
        # work in flight and nothing that follows.
        if self._kernel is not None:
            self._kernel.interrupt()

    def reply_input(self, input_id: protocol.ItemId, value: str) -> None:
        """Refuse: runs here cannot prompt, so no input is pending."""
        del input_id, value
        msg = "This host does not offer input.reply"
        raise Unsupported(msg)

    def forget(self, run_id: protocol.RunId) -> None:
        """Drop later kernel messages for a run the host released."""
        self._translators.forget(run_id)

    def apply(self, command: CommandMessage) -> None:
        """Send the kernel an edit in turn with the runs handed over."""

        def put() -> None:
            if self._kernel is not None and self._instantiated:
                self._kernel.send(command)

        self._handover.submit(put)

    # Kernel notifications

    def _notify(self, message: KernelMessage) -> None:
        self._view.add_raw_notification(message)
        notification = deserialize_kernel_message(message)
        if isinstance(notification, VariableValuesNotification):
            for reported in variable_messages(notification):
                self._observe(reported)
            return
        translator, reports = self._translators.feed(notification, view=self._view)
        for reported in reports:
            self._observe(reported)
        if translator is None:
            return
        if (
            translator.run_id in self._interrupt_requested
            and translator.started
            and not translator.completed
            and self._kernel is not None
        ):
            # The cancellation arrived after the kernel started this run.
            self._interrupt_requested.discard(translator.run_id)
            self._kernel.interrupt()
        if translator.completed:
            self._finish(translator)


def _execution_requests(
    document: Document,
) -> dict[protocol.CellId, ExecuteCellCommand]:
    return {
        cell.id: ExecuteCellCommand(
            cell_id=CellId_t(cell.id),
            code=cell.code,
            code_fingerprint=cell.code_fingerprint,
        )
        for cell in document
    }


def _document_cells(contents: Contents) -> list[DocumentCell]:
    cells: list[DocumentCell] = []
    for cell in contents.cells:
        config = CellConfig.from_dict(cell.config, warn=False)
        cells.append(
            DocumentCell(
                protocol.CellId(cell.id),
                cell.code,
                cell.name,
                protocol.CellConfig(
                    column=config.column,
                    disabled=config.disabled,
                    hide_code=config.hide_code,
                    expand_output=config.expand_output,
                ),
            )
        )
    return cells


def _contents(document: Document) -> Contents:
    return Contents(
        cells=[
            Cell(
                id=cell.id,
                code=cell.code,
                name=cell.name,
                config=msgspec.structs.asdict(cell.config),
            )
            for cell in document
        ],
        app_config=dict(document.app_config),
    )


class HostBridge:
    """The host and its notebooks, as JavaScript calls them.

    `call` serves notebook operations through marimo's transport-free
    `dispatch`, and `subscribe` serves both streams. The other methods are
    the extension's own: they open, mirror, and close VS Code documents
    and choose where each notebook's kernel runs.
    """

    def __init__(
        self,
        kernels: WasmKernels,
        callbacks: DocumentCallbacks,
        *,
        name: str = "VS Code",
    ) -> None:
        self._kernels = kernels
        self._callbacks = callbacks
        self._entries: dict[str, _Entry] = {}
        self._subscriptions: dict[str, Callable[[], None]] = {}
        self._save_lock = asyncio.Lock()
        self.host = Host(operations=OPERATIONS)
        self._project_id = mint(protocol.ProjectId, "p")
        self.host.update_project(
            protocol.Project(
                id=self._project_id,
                name=name,
                root=None,
                operations=(),
                status="indexed",
                message=None,
            )
        )
        self.mutations = Mutations(self.host)
        self._api: protocol.api.Api[Context] = protocol.api.Api(
            host=HostHandlers(), notebook=NotebookHandlers(self)
        )

    # Protocol operations

    async def call(self, raw: str) -> str:
        """Serve an operation call and reply with its status and body."""
        self.mutations.expire()
        status: int
        body: msgspec.Struct | None
        try:
            call = msgspec.json.decode(raw, type=protocol.api.Call)
        except msgspec.DecodeError as e:
            failure = problem("invalid-request", str(e))
            status, body = failure.status, failure
        else:
            status, body = await dispatch(
                self.mutations, self._api, call, Context(allow_input=False)
            )
        return msgspec.json.encode({"status": status, "body": body}).decode()

    async def subscribe(  # noqa: PLR0913, PLR0917
        self,
        subscription_id: str,
        notebook_id: str | None,
        cursor: str | None,
        kinds: str | None,
        run_id: str | None,
        emit: Callable[[str], None],
        attachment: str | None = None,
    ) -> str:
        """Send a stream's snapshot or replay, then its live events, to `emit`.

        Replies like `call`, with no body once the stream is open. A
        notebook stream attaches its client as `attachment` names it,
        until `unsubscribe`.
        """
        self.mutations.expire()
        self.unsubscribe(subscription_id)
        wanted = set(kinds.split(",")) if kinds else None
        detach: Callable[[], None] | None = None
        try:
            if notebook_id is not None:
                notebook = await self.host.notebook(notebook_id)
                client = (
                    msgspec.json.decode(attachment, type=dict[str, str])
                    if attachment
                    else {}
                )
                # Attached first, as the server does, so the snapshot has it.
                attached = notebook.attach(
                    identity=client.get("identity"),
                    kind=client.get("kind"),
                    name=client.get("name"),
                )
                detach = lambda: notebook.detach(attached.id)  # noqa: E731
            initial = self.host.events(
                cursor, notebook_id=notebook_id, kinds=wanted, run_id=run_id
            )
        except HostError as e:
            if detach is not None:
                detach()
            failure = e.problem()
            return msgspec.json.encode(
                {"status": failure.status, "body": failure}
            ).decode()

        def send(event: RoutedEvent) -> None:
            emit(serialize_event(event))

        # The snapshot and the subscription share this turn of the event loop.
        unsubscribe = self.host.subscribe(
            send, notebook_id=notebook_id, kinds=wanted, run_id=run_id
        )

        def close() -> None:
            unsubscribe()
            if detach is not None:
                with contextlib.suppress(NotFound):
                    detach()

        self._subscriptions[subscription_id] = close
        for event in initial:
            send(event)
        return msgspec.json.encode({"status": 200, "body": None}).decode()

    def unsubscribe(self, subscription_id: str) -> None:
        """End a stream `subscribe` opened."""
        close = self._subscriptions.pop(subscription_id, None)
        if close is not None:
            close()

    # NotebookBridge

    async def edit(
        self,
        notebook_id: str,
        changes: Sequence[protocol.Change],
        *,
        request_id: str,
    ) -> Result[protocol.EditResponse, PreconditionFailed]:
        """Apply an edit to VS Code's document, then answer from the mirror."""
        notebook = await self.host.notebook(notebook_id)
        result = notebook.document.apply(changes)
        if isinstance(result, Stale):
            # The mirror's own edit describes the stale change, applying nothing.
            return notebook.edit(changes, request_id=request_id)
        proposed, applied = result
        if not applied.changed:
            return notebook.edit(changes, request_id=request_id)
        raw = msgspec.json.encode(_contents(proposed)).decode()
        if not await self._callbacks.apply_edit(notebook_id, raw, request_id):
            msg = "VS Code did not apply the edit"
            raise Conflict(msg)
        document = notebook.document
        cells: dict[str, protocol.CellVersion | None] = {}
        for cell_id in applied.cells:
            cell = document.cell(cell_id)
            cells[cell_id] = (
                None if cell is None else notebook._cell_version(cell)  # noqa: SLF001
            )
        return Ok(
            protocol.EditResponse(
                document=notebook._document_record,  # noqa: SLF001
                cells=cells,
            )
        )

    async def save(
        self,
        notebook_id: str,
        *,
        if_match: Sequence[str] | None,
        decisions: Mapping[str, str],
        request_id: str,
    ) -> Result[protocol.EditResponse, PreconditionFailed]:
        """Save VS Code's document, which serializes the mirrored revision."""
        notebook = await self.host.notebook(notebook_id)
        async with self._save_lock:
            if decisions:
                msg = "Saves do not take decisions"
                raise Invalid(msg)
            if if_match is not None:
                current = notebook.require_revision(if_match)
                if not current.ok:
                    return current
            revision = notebook.document
            if not await self._callbacks.save(notebook_id):
                msg = "VS Code did not save the notebook"
                raise Conflict(msg)
            document = notebook.mark_saved(revision.etag, request_id=request_id)
            return Ok(protocol.EditResponse(document=document, cells={}))

    # The extension's own operations

    async def open_notebook(self, raw: str) -> str:
        """Add a VS Code document to the catalog and return its notebook id."""
        request = msgspec.json.decode(raw, type=OpenRequest)
        notebook_id = mint(protocol.NotebookId, "n")
        entry = _Entry(
            id=notebook_id,
            path=request.path,
            initial=request.contents,
            editor=NotebookDocument(
                [to_notebook_cell(cell) for cell in request.contents.cells]
            ),
        )
        self._entries[notebook_id] = entry
        self.host.add_notebook(
            protocol.Notebook(
                id=notebook_id,
                project_id=self._project_id,
                name=request.name,
                path=request.path,
                modified_at=None,
                operations=OPERATIONS,
            ),
            lambda record, sink: self._initialize(entry, record, sink),
        )
        await self.host.notebook(notebook_id)
        return notebook_id

    def _initialize(
        self, entry: _Entry, record: protocol.Notebook, sink: Sink
    ) -> Notebook:
        contents = entry.initial or Contents(cells=[])
        entry.initial = None
        document = Document(_document_cells(contents), contents.app_config)
        holder: list[Notebook] = []

        def observe(message: be.Message) -> None:
            if holder:
                holder[0].observe(message)

        def cell_order() -> Sequence[str]:
            return [cell.id for cell in holder[0].document] if holder else ()

        backend = NativeBackend(self._kernels, entry, observe, cell_order)
        notebook = Notebook(
            record.id,
            document,
            Executions(),
            backend,
            sink,
            saved_etag=document.etag,
        )
        backend.document = lambda: notebook.document
        holder.append(notebook)
        entry.backend = backend
        return notebook

    def replace(
        self, notebook_id: str, raw: str, request_id: str | None = None
    ) -> None:
        """Mirror VS Code's whole document into the host document."""
        entry = self._entry(notebook_id)
        notebook = self.host.peek_notebook(notebook_id)
        if notebook is None:
            msg = f"no notebook {notebook_id}"
            raise NotFound(msg)
        contents = msgspec.json.decode(raw, type=Contents)
        notebook.replace(
            _document_cells(contents),
            contents.app_config,
            request_id=request_id,
        )
        _, update = documents.apply_to_document(entry.editor, notebook.document)
        if update is not None and entry.backend is not None:
            entry.backend.apply(update)

    def mark_saved(self, notebook_id: str) -> None:
        """Record that VS Code saved the document as the mirror holds it."""
        notebook = self.host.peek_notebook(notebook_id)
        if notebook is not None:
            notebook.mark_saved(notebook.document.etag)

    def set_environment(self, notebook_id: str, raw: str) -> None:
        """Choose the Python that `runtime.start` runs the kernel in."""
        self._entry(notebook_id).environment = msgspec.json.decode(
            raw, type=Environment
        )

    def close_notebook(self, notebook_id: str) -> None:
        """Remove a closed VS Code document and stop its kernel."""
        entry = self._entries.pop(notebook_id, None)
        if entry is None:
            return
        if entry.backend is not None:
            entry.backend.close()
        self.host.remove_notebook(notebook_id)

    def _entry(self, notebook_id: str) -> _Entry:
        entry = self._entries.get(notebook_id)
        if entry is None:
            msg = f"no notebook {notebook_id}"
            raise NotFound(msg)
        return entry

    # Kernel processes

    def handle_kernel_bytes(self, process_id: str, chunk: bytes) -> None:
        """Deliver a kernel bridge's stdout bytes."""
        self._kernels.accept(process_id, bytes(chunk))

    def handle_kernel_exit(
        self,
        process_id: str,
        code: int | None,
        signal: str | None,
        stderr: str | None,
    ) -> None:
        """Report that a kernel bridge's process exited."""
        self._kernels.exited(process_id, code, signal, stderr)

    def close(self) -> None:
        """Stop every kernel and end every stream."""
        for subscription_id in list(self._subscriptions):
            self.unsubscribe(subscription_id)
        for notebook_id in list(self._entries):
            self.close_notebook(notebook_id)
        self._kernels.close_all()
