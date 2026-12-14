# Copyright 2026 Marimo. All rights reserved.

"""Check the identifier spans exposed to notebook language servers."""

import re

import pytest

from marimo_lsp import analysis


@pytest.mark.parametrize(
    "marked",
    [
        """«_x» = 42
def read():
    return «_x»
def shadow(_x):
    return _x
values = [_x for _x in range(5)]
text = "_x" + f"{«_x»} {obj._x}"  # _x""",
        """def outer():
    def read():
        return _x
    _x = 42
    return read""",
        """import math as «_m»
from pkg import _a as «_a»
async def «_f»():
    return «_m».sqrt(«_a»)
class «_C»:
    _attr = 1
x = «_C»._attr""",
        """«_x» = 1
def f():
    global «_x», «_y», «_x»
    return «_x»""",
        """match data:
    case {"value": «_x», **«_rest»}:
        print(«_x», «_rest»)
    case [*«_items»]:
        print(«_items»)""",
        """«_x» = "🍊"; «_π» = «_x»
s = f"🍐 {«_π»}" """,
        "«_df» = 1\nprint(«_df».)",
        "«_df» = 1\n«_df».  # comment\nx = «_df»",
        "print('🍊', «_π». , «_x»); import math as «_m»",
        "print(«_df».  # comment\n)",
        "x = 1\r«_df» = x\r\n«_df».",
        "print(«_missing», __name__, «_», «__», ___mo_abcd)",
        "x = 1",
        "«_x» = ",
        "«_df» = 2\nx = ",
        "«_df» = 2\nx =\nprint(«_df»)",
        "_x = 1\nfrom pkg import *",
    ],
)
def test_find_local_name_ranges(marked: str) -> None:
    # Each «...» marks one expected range. An emoji can occupy two UTF-16 units.
    code = marked.replace("«", "").replace("»", "")
    expected = []
    for line, text in enumerate(marked.splitlines()):
        for match in re.finditer("«([^»]+)»", text):
            before = text[: match.start()].replace("«", "").replace("»", "")
            start = len(before.encode("utf-16-le")) // 2
            end = start + len(match[1].encode("utf-16-le")) // 2
            expected.append((line, start, line, end))
    assert [
        (span.start.line, span.start.character, span.end.line, span.end.character)
        for span in analysis.find_local_name_ranges(code)
    ] == expected
