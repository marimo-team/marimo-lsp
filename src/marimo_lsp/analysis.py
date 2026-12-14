# Copyright 2026 Marimo. All rights reserved.

"""Identify the names that marimo keeps local to each notebook cell.

Two cells can each define `_data`. To keep those variables separate in a
single Python document, the extension needs the location of every definition
and reference that marimo would rename.
"""

from __future__ import annotations

import ast
import io
import tokenize
from typing import TYPE_CHECKING
from unicodedata import normalize

from marimo._ast.compiler import module_compile
from marimo._ast.visitor import ScopedVisitor
from marimo._core import protocol
from marimo._core.document import normalize_code
from marimo._server.host.analysis import CellAnalyzer

from marimo_lsp._generated import CellAnalysis

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence

    from marimo._core.document import Document

# ScopedVisitor prefixes cell-local names with the cell ID. A colon makes
# the prefix impossible to confuse with an identifier in the original code.
_MARKER_CELL_ID = "cell:"
_LOCAL_PREFIX = f"_{_MARKER_CELL_ID}"

# Python's AST uses one-based line numbers and zero-based UTF-8 byte offsets.
type _NameSpan = tuple[int, int, int]  # line, start, end (exclusive)


class NotebookAnalyzer:
    """Analyze successive revisions of one open notebook.

    Reuse the same instance across edits. Each call updates marimo's dependency
    graph and keeps name ranges only for cells in the current revision.
    """

    def __init__(self) -> None:
        self._analyze_cells = CellAnalyzer()
        self._range_cache: dict[tuple[protocol.CellId, str], list[protocol.Range]] = {}

    def __call__(self, document: Document) -> dict[protocol.CellId, CellAnalysis]:
        """Return dependencies, diagnostics and cell-local name ranges by cell ID."""
        findings = self._analyze_cells(document)
        current_ranges = {}
        result = {}
        for cell in document:
            # Name ranges depend only on the cell's source, even if the graph changes.
            key = (cell.id, cell.code)
            ranges = self._range_cache.get(key)
            if ranges is None:
                ranges = find_local_name_ranges(cell.code)
            current_ranges[key] = ranges
            analysis = findings[cell.id]
            result[cell.id] = CellAnalysis(
                defs=list(analysis.defs),
                refs=list(analysis.refs),
                parents=list(analysis.parents or ()),
                diagnostics=list(analysis.diagnostics),
                local_name_ranges=ranges,
            )
        self._range_cache = current_ranges
        return result


def _parse_for_names(code: str) -> ast.Module:
    """Recover names while the user is typing an attribute or assignment."""
    try:
        return module_compile(code)
    except SyntaxError as error:
        if not error.lineno or not error.offset:
            raise
        # In `print(_df.)` the parser points at the closing parenthesis.
        # Find the preceding token, skipping comments and line continuations.
        error_position = (error.lineno, error.offset - 1)
        previous = None
        for token in tokenize.generate_tokens(io.StringIO(code).readline):
            if token.start >= error_position:
                break
            if token.type not in (tokenize.COMMENT, tokenize.NL):
                previous = token
        if previous is None:
            raise
        # Only repair the parse tree. Keep every identifier at its original
        # offset and send the incomplete expression to the type checker.
        row, column = previous.start
        lines = code.split("\n")
        line = lines[row - 1]
        if previous.exact_type == tokenize.DOT:
            lines[row - 1] = line[:column] + " " + line[column + 1 :]
        elif previous.exact_type == tokenize.EQUAL and not line[column + 1 :].strip():
            lines[row - 1] = line + " 0"
        else:
            raise
        return module_compile("\n".join(lines))


def find_local_name_ranges(code: str) -> list[protocol.Range]:
    """Return the ranges of cell-local definitions and references in source order.

    Each range covers one identifier in the original cell. Lines and UTF-16
    columns start at zero and the end is exclusive. For example, in
    `_x = obj._x` only the first `_x` belongs to the cell.

    A trailing dot or unfinished assignment is allowed. If analysis still
    fails, return no ranges. The type checker then sees the original cell
    and may suggest its private names in other cells until the next edit.
    """
    if "_" not in code:
        return []
    # Match compile_cell's handling of nonbreaking spaces.
    code = normalize_code(code).replace("\u00a0", " ")
    try:
        tree = _parse_for_names(code)
        ScopedVisitor(_MARKER_CELL_ID).visit(tree)
    except (SyntaxError, ValueError, tokenize.TokenError):
        return []

    # A later assignment can make an earlier reference local to a function.
    # Wait for the visitor to resolve those references before collecting names.
    spans: list[_NameSpan] = []
    bindings = []
    for node in ast.walk(tree):
        match node:
            case ast.Name() if node.id.startswith(_LOCAL_PREFIX):
                assert node.end_col_offset is not None
                spans.append((node.lineno, node.col_offset, node.end_col_offset))
                continue
            # These nodes store names as strings. Their own ranges cover more
            # than the identifier, so we need the original tokens as well.
            case (
                ast.FunctionDef(name=name)
                | ast.AsyncFunctionDef(name=name)
                | ast.ClassDef(name=name)
                | ast.MatchAs(name=name)
                | ast.MatchStar(name=name)
                | ast.alias(asname=name)
                | ast.MatchMapping(rest=name)
            ):
                names = (name,)
            case ast.Global():
                names = set(node.names)
            case _:
                continue
        bindings.extend(
            (node, name.removeprefix(_LOCAL_PREFIX))
            for name in names
            if name and name.startswith(_LOCAL_PREFIX)
        )
    if bindings:
        spans.extend(_binding_spans(code, bindings))
    utf8_lines = code.encode().split(b"\n")
    return [_utf16_range(utf8_lines, span) for span in sorted(spans)]


def _binding_spans(
    code: str,
    bindings: Sequence[tuple[ast.stmt | ast.alias | ast.pattern, str]],
) -> Iterator[_NameSpan]:
    """Locate binding names within their enclosing AST nodes."""
    tokens_by_name: dict[str, list[_NameSpan]] = {}
    for token in tokenize.generate_tokens(io.StringIO(code).readline):
        if token.type == tokenize.NAME and token.string.startswith("_"):
            # Python normalizes identifiers when parsing, but positions refer
            # to the original spelling. Convert token columns to AST byte offsets.
            row, column = token.start
            start = len(token.line[:column].encode())
            end = start + len(token.string.encode())
            name = normalize("NFKC", token.string)
            tokens_by_name.setdefault(name, []).append((row, start, end))

    for node, name in bindings:
        assert node.end_lineno is not None
        assert node.end_col_offset is not None
        node_start = (node.lineno, node.col_offset)
        node_end = (node.end_lineno, node.end_col_offset)
        matches = tokens_by_name.get(name, [])
        # Aliases and patterns bind the last match, as in `import _x as _x`.
        if isinstance(node, (ast.alias, ast.pattern)):
            matches = reversed(matches)
        for row, start, end in matches:
            if node_start <= (row, start) and (row, end) <= node_end:
                yield row, start, end
                # A global declaration can list the same name more than once.
                if not isinstance(node, ast.Global):
                    break


def _utf16_range(utf8_lines: list[bytes], span: _NameSpan) -> protocol.Range:
    """Convert a Python identifier span to editor coordinates."""
    row, start, end = span
    line = row - 1
    encoded = utf8_lines[line]

    def position(offset: int) -> protocol.Position:
        units = len(encoded[:offset].decode().encode("utf-16-le")) // 2
        return protocol.Position(line=line, character=units)

    return protocol.Range(start=position(start), end=position(end))
