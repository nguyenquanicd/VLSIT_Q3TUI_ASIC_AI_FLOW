"""One selection statement per assigned signal (VLSIT rule COM-13 / P37; R12 of the project rule file): in one `always_ff` or `always_comb`,
every assignment to a signal belongs to one top-level `if` / `else if` chain or one `case`. Two independent top-level statements that both
assign it (`if (a) x <= 0; if (b) x <= 1;`) hide the priority in statement order. Text-based on comment-free code (same method as the
companion skill's `vlsit_rtl_check.py`): the reset branch that opens a sequential process and, in an `always_comb`, the plain top-level
assignments (the defaults) are not counted. A signal is counted by its name, so the elements of a vector or array count as one signal."""

from __future__ import annotations

import re

_IF = re.compile(r"(?:unique0?\s+|priority\s+)?if\b")
_CASE = re.compile(r"(?:unique0?\s+|priority\s+)?case[zx]?\b")
_LOOP = re.compile(r"(?:for|while|foreach)\b")
_RESET = re.compile(r"\s*(?:!|~)\s*\w*(?:rst|reset)\w*\s*$|\s*\w*(?:rst|reset)\w*\s*==\s*1'b0\s*$", re.I)
_LHS = re.compile(r"(?:^|[;)]|\bbegin\b|\belse\b|(?<![?:\]]):(?![:\d]))\s*([A-Za-z_]\w*)(?:\s*\[(?:[^\[\]]|\[[^\[\]]*\])*\])*\s*(?:<=|=)(?!=)")
_KEYWORDS = {"if", "else", "case", "casez", "casex", "begin", "end", "for", "default", "assign", "while", "foreach"}


def _paren(code: str, i: int) -> int:
    """Index of the `)` that closes the `(` at i (-1: none)."""
    depth = 0
    for k in range(i, len(code)):
        if code[k] == "(":
            depth += 1
        elif code[k] == ")":
            depth -= 1
            if depth == 0:
                return k
    return -1


def _begin(code: str, i: int) -> tuple[int, int, int]:
    """(inside start, inside end, index after `end`) of the begin block at i."""
    depth = 0
    for m in re.finditer(r"\b(begin|end)\b", code[i:]):
        depth += 1 if m.group(1) == "begin" else -1
        if depth == 0:
            return i + 5, i + m.start(), i + m.end()
    return i + 5, len(code), len(code)


def _skip(code: str, i: int) -> int:
    while i < len(code) and code[i].isspace():
        i += 1
    return i


def _statement_end(code: str, i: int) -> int:
    """Index after the statement that starts at i: a begin block, an if chain, a case, a loop or a simple statement."""
    i = _skip(code, i)
    if i >= len(code):
        return i
    if re.match(r"begin\b", code[i:]):
        return _begin(code, i)[2]
    m = _IF.match(code[i:])
    if m:
        pos = i + m.end()
        while True:
            p = code.find("(", pos)
            q = _paren(code, p) if p >= 0 else -1
            if q < 0:
                return len(code)
            body_end = _statement_end(code, q + 1)
            e = re.match(r"\s*else\b", code[body_end:])
            if not e:
                return body_end
            k = body_end + e.end()
            m2 = re.match(r"\s*(?:unique0?\s+|priority\s+)?if\b", code[k:])
            if not m2:
                return _statement_end(code, k)
            pos = k + m2.end()
    if _CASE.match(code[i:]):
        depth = 0
        for m in re.finditer(r"\b(case[zx]?|endcase)\b", code[i:]):
            depth += 1 if m.group(1) != "endcase" else -1
            if depth == 0:
                return i + m.end()
        return len(code)
    if _LOOP.match(code[i:]):
        p = code.find("(", i)
        q = _paren(code, p) if p >= 0 else -1
        return _statement_end(code, q + 1) if q >= 0 else len(code)
    k = code.find(";", i)
    return len(code) if k < 0 else k + 1


def _top(code: str, start: int, end: int) -> list[tuple[int, int]]:
    out, i = [], start
    while True:
        i = _skip(code, i)
        if i >= end:
            return out
        j = _statement_end(code, i)
        if j <= i:
            return out
        out.append((i, min(j, end)))
        i = j


def _process_statements(code: str, start: int, end: int) -> list[tuple[int, int]]:
    i = _skip(code, start)
    s, e = i, end
    if re.match(r"begin\b", code[i:]):
        s, e, _ = _begin(code, i)
        label = re.match(r"\s*:\s*\w+", code[s:e])
        if label:
            s += label.end()
    stmts = _top(code, s, e)
    if stmts:
        a, b = stmts[0]
        p = code.find("(", a)
        q = _paren(code, p) if p >= 0 else -1
        if _IF.match(code[a:]) and q > 0 and _RESET.match(code[p + 1:q]):
            body_end = _statement_end(code, q + 1)
            rest = stmts[1:]
            e2 = re.match(r"\s*else\b", code[body_end:b])
            if e2:
                k = _skip(code, body_end + e2.end())
                if re.match(r"begin\b", code[k:]):
                    s2, end2, _ = _begin(code, k)
                    rest = _top(code, s2, end2) + rest
                else:
                    rest = [(k, b)] + rest
            stmts = rest
    return stmts


def violations(code: str) -> list[tuple[str, str, str, int, int]]:
    """(signal, process kind, the statement that assigns it again, its index, the index of the earlier one) per violation."""
    out = []
    for m in re.finditer(r"\b(always_comb|always_ff)\b", code):
        kind, i = m.group(1), m.end()
        if code[i:].lstrip().startswith("@"):
            p = code.find("(", i)
            q = _paren(code, p) if p >= 0 else -1
            i = q + 1 if q >= 0 else i
        end = _statement_end(code, i)
        seen: dict[str, int] = {}
        for a, b in _process_statements(code, i, end):
            selection = bool(_IF.match(code[a:]) or _CASE.match(code[a:]) or _LOOP.match(code[a:]) or re.match(r"begin\b", code[a:]))
            if kind == "always_comb" and not selection:
                continue  # the default assignments at the top (COM-02 / R4)
            names = {x.group(1) for x in _LHS.finditer(code, a, b)} - _KEYWORDS
            for n in sorted(names):
                if n in seen:
                    out.append((n, kind, code[a:b].split("\n")[0].strip(), a, seen[n]))
                seen[n] = a
    return out
