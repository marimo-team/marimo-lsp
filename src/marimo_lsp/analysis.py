# Copyright 2026 Marimo. All rights reserved.

"""Supplement marimo's dependency graph with cell-local Python identifiers."""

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

# This prefix cannot occur in a Python identifier. The tree is never executed.
_MARKER = "cell:"
_PREFIX = f"_{_MARKER}"


class Analyzer:
    """Keep only the current sources and their ranges for one open notebook."""

    def __init__(self) -> None:
        self._analyze = CellAnalyzer()
        self._ranges: dict[tuple[protocol.CellId, str], list[protocol.Range]] = {}

    def __call__(self, document: Document) -> dict[protocol.CellId, CellAnalysis]:
        """Reuse private ranges across edits that only affect other cells."""
        findings = self._analyze(document)
        ranges = {}
        result = {}
        for cell in document:
            key = (cell.id, cell.code)
            ranges[key] = (
                self._ranges[key] if key in self._ranges else private_names(cell.code)
            )
            analysis = findings[cell.id]
            result[cell.id] = CellAnalysis(
                defs=list(analysis.defs),
                refs=list(analysis.refs),
                parents=list(analysis.parents or ()),
                diagnostics=list(analysis.diagnostics),
                private_names=ranges[key],
            )
        self._ranges = ranges
        return result


def _parse(code: str, lines: list[str]) -> ast.Module:
    try:
        return module_compile(code)
    except SyntaxError as error:
        if not error.lineno or not error.offset or "." not in code:
            raise
        # The parser points just past a dangling dot, often at a closing
        # parenthesis. Ignore intervening whitespace and comments.
        failure = (error.lineno, error.offset - 1)
        previous = None
        for token in tokenize.generate_tokens(io.StringIO(code).readline):
            if token.start >= failure:
                break
            if token.type not in (tokenize.COMMENT, tokenize.NL):
                previous = token
        if previous is None or previous.exact_type != tokenize.DOT:
            raise
        # Blanking the dot preserves every original byte and UTF-16 offset.
        row, col = previous.start
        line = lines[row - 1]
        lines[row - 1] = line[:col] + " " + line[col + 1 :]
        return module_compile("\n".join(lines))


def private_names(code: str) -> list[protocol.Range]:
    """Locate the identifiers marimo mangles, in source order and UTF-16 units."""
    if "_" not in code:
        return []
    # Match compile_cell's normalization. Both spaces occupy one UTF-16 unit.
    code = normalize_code(code).replace("\u00a0", " ")
    lines = code.split("\n")
    try:
        tree = _parse(code, lines)
        ScopedVisitor(_MARKER).visit(tree)
    except (SyntaxError, ValueError, tokenize.TokenError):
        # CellAnalyzer reports syntax errors against the unmodified source.
        return []

    # A later binding can undo an earlier rename in a nested function.
    # Inspect the final tree, after the visitor has resolved forward references.
    spans = []
    bindings = []
    for node in ast.walk(tree):
        match node:
            case ast.Name() if node.id.startswith(_PREFIX):
                assert node.end_col_offset is not None
                spans.append((node.lineno, node.col_offset, node.end_col_offset))
                continue
            # These names are strings on a larger node. Locate their tokens below.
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
            (node, name.removeprefix(_PREFIX))
            for name in names
            if name and name.startswith(_PREFIX)
        )
    if bindings:
        spans.extend(_binding_spans(code, bindings))
    return [_range(lines, *span) for span in sorted(spans)]


def _binding_spans(
    code: str,
    bindings: Sequence[tuple[ast.stmt | ast.alias | ast.pattern, str]],
) -> Iterator[tuple[int, int, int]]:
    # Token columns count code points. Index them by the AST's UTF-8 offsets.
    tokens: dict[str, list[tuple[int, int, int]]] = {}
    for token in tokenize.generate_tokens(io.StringIO(code).readline):
        if token.type == tokenize.NAME and token.string.startswith("_"):
            row, col = token.start
            start = len(token.line[:col].encode())
            end = start + len(token.string.encode())
            tokens.setdefault(normalize("NFKC", token.string), []).append(
                (row, start, end)
            )
    for node, name in bindings:
        assert node.end_lineno is not None
        assert node.end_col_offset is not None
        first = (node.lineno, node.col_offset)
        last = (node.end_lineno, node.end_col_offset)
        matches = tokens.get(name, [])
        # In "from pkg import _x as _x" only the last name is the alias.
        for row, start, end in (
            reversed(matches) if isinstance(node, (ast.alias, ast.pattern)) else matches
        ):
            if first <= (row, start) and (row, end) <= last:
                yield row, start, end
                if not isinstance(node, ast.Global):
                    break


def _range(lines: list[str], row: int, start: int, end: int) -> protocol.Range:
    line = row - 1
    encoded = lines[line].encode()

    def position(offset: int) -> protocol.Position:
        units = len(encoded[:offset].decode().encode("utf-16-le")) // 2
        return protocol.Position(line=line, character=units)

    return protocol.Range(start=position(start), end=position(end))
