"""What a test-case writer needs, found by code and given in its prompt — not fetched by the writer turn by turn.

rv32iv (Sonnet, a writer of 6 tests): 48 tool calls, 50 turns, 5.48M input tokens — 9 Reads / Greps of the spec in slices (some read
twice), 4 of tb_top.sv, other tests for their style; every result re-sent on every later turn. Here code gives, once, in the prompt:

- the spec sections the tests' requirements come from (`source_section` of the structured spec, e.g. "§5.4; §10.1") and the sections the
  tests' own text names ("§22", "section 6.2", "mục 6.2"), each up to the next heading of its level (a long one: its start and the lines of
  the rest);
- the spec lines that define an id the tests use (ASM-028, a table row or a definition line) outside those sections;
- the bodies of the tb_top tasks / functions the tests name (the digest has only their prototypes);
- one test already written and reviewed, as an example of the conventions in use.

`Bundle.lines`: the lines of each file the prompt holds — the stage's `context_lines`, so a Read of them is refused (runtime.check_read_again).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from q3tui.flows.dv.plain import topapi

SECTION_CHARS = 12_000  # one section at most (a whole chapter: its start, then where the rest is)
SPEC_CHARS = 40_000  # all the sections of one writer at most
BODY_CHARS = 16_000  # the tb_top bodies at most
EXAMPLE_CHARS = 9_000  # the example test at most

_HEAD = re.compile(r"^(#{1,6})\s+(?:§\s*)?(\d+(?:\.\d+)*)\.?(?:\s+|$)(.*)$")
_REF = re.compile(r"(?:§\s*|\b(?:section|sections|mục|chương|chapter)\s+)(\d+(?:\.\d+)*)", re.I)
_ID = re.compile(r"\b([A-Z][A-Z0-9]{1,9}(?:-[A-Z][A-Z0-9]{0,9})*-\d{1,4})\b")  # ASM-028, MEM-002, REQ-FUNC-011
_NOT_DEFINED = re.compile(r"^(?:REQ|TC|FEAT|Q|Q-TP)-\d+$")  # (Q3TUI's own ids: requirements are given by text; tests / questions are not the spec's)


@dataclass
class Bundle:
    text: str = ""
    lines: dict[Path, list[tuple[int, int, str]]] = field(default_factory=dict)
    sections: list[str] = field(default_factory=list)  # (for the log: the section numbers given)


def headings(lines: list[str]) -> list[tuple[int, int, str, str]]:
    """(index, level, number, title) of each numbered heading."""
    out = []
    fence = False
    for i, ln in enumerate(lines):
        if ln.lstrip().startswith("```"):
            fence = not fence
        if not fence and (m := _HEAD.match(ln)):
            out.append((i, len(m.group(1)), m.group(2), m.group(3).strip()))
    return out


def section_range(heads: list[tuple[int, int, str, str]], n_lines: int, number: str) -> tuple[int, int] | None:
    """[start, end) of the section numbered `number` (up to the next heading of its level or higher)."""
    for k, (i, lv, num, _t) in enumerate(heads):
        if num == number:
            end = next((j for j, l2, _n, _t2 in heads[k + 1:] if l2 <= lv), n_lines)
            return i, end
    return None


def _pieces(text: str) -> list[tuple[str | None, list[str]]]:
    """(section number, ids) of each reference in a text: "§3 REQ-FUNC-011; §10.5" → [("3", ["REQ-FUNC-011"]), ("10.5", [])]. A section
    named with an id is that id's line, not the whole section (§3 is the requirements table)."""
    out = []
    for piece in re.split(r"[;,]|\band\b", text):
        sec = _REF.search(piece)
        ids = [i for i in _ID.findall(piece) if not _NOT_DEFINED.match(i)]
        if sec or ids:
            out.append((sec.group(1) if sec else None, ids))
    return out


def refs(cases: list[dict], req_meta: dict[str, dict]) -> list[str]:
    """The section numbers of the tests' requirements and those their text names (without an id that pins the line), in order, no repeats;
    a section inside another one given is left out."""
    out: list[str] = []
    for c in cases:
        texts = [str((req_meta.get(r) or {}).get("source_section") or "") for r in c.get("req_ids") or []]
        texts += [str(v) for k, v in c.items() if k != "tc_id" and isinstance(v, str)]
        texts += [json.dumps(v, ensure_ascii=False) for k, v in c.items() if isinstance(v, (list, dict))]
        for t in texts:
            for sec, ids in _pieces(t):
                if sec and not ids:
                    out.append(sec)
    seen: list[str] = []
    for n in out:
        if n not in seen:
            seen.append(n)
    return [n for n in seen if not any(n != m and n.startswith(m + ".") for m in seen)]


def ids_used(cases: list[dict], req_meta: dict[str, dict]) -> list[str]:
    """The spec's ids the tests and their requirements' sources name (ASM-028, MEM-002, REQ-FUNC-011)."""
    text = json.dumps(cases, ensure_ascii=False) + " ".join(str((req_meta.get(r) or {}).get("source_section") or "")
                                                            for c in cases for r in c.get("req_ids") or [])
    out: list[str] = []
    for i in _ID.findall(text):
        if not _NOT_DEFINED.match(i) and i not in out:
            out.append(i)
    return out


def definition_lines(lines: list[str], ident: str) -> list[int]:
    """The lines that define `ident`: a table row whose first cell holds it, a list item / line that starts with it (bold or code)."""
    pat = re.compile(rf"^\s*(?:\|\s*|[-*]\s+)?[`*]*{re.escape(ident)}\b")
    return [i for i, ln in enumerate(lines) if pat.match(ln)]


def table_header(lines: list[str], i: int) -> int | None:
    """The header row of the Markdown table line `i` is in (the line above its |---| separator), or None."""
    if not lines[i].lstrip().startswith("|"):
        return None
    k = i
    while k > 0 and lines[k - 1].lstrip().startswith("|"):
        k -= 1
    return k if k + 1 < len(lines) and re.match(r"^\s*\|[\s:|-]+\|\s*$", lines[k + 1]) else None


def spec_part(spec_path: Path, rel: str, cases: list[dict], req_meta: dict[str, dict], bundle: Bundle) -> str:
    try:
        lines = spec_path.read_text(errors="replace").splitlines()
    except OSError:
        return ""
    heads = headings(lines)
    title = {num: t for _i, _l, num, t in heads}
    parts: list[str] = []
    taken: set[int] = set()
    budget = SPEC_CHARS
    for num in refs(cases, req_meta):
        rng = section_range(heads, len(lines), num)
        if rng is None or budget <= 0:
            continue
        a, b = rng
        if a in taken:
            continue
        body, size, end = [], 0, a
        for k in range(a, b):
            if size + len(lines[k]) + 1 > min(SECTION_CHARS, budget) and k > a:
                break
            body.append(lines[k])
            size += len(lines[k]) + 1
            end = k + 1
        budget -= size
        taken |= set(range(a, end))
        more = f"\n… (the rest of §{num}: lines {end + 1}–{b} — Read them if a test needs them)" if end < b else ""
        parts.append(f"#### `{rel}` lines {a + 1}–{end}: §{num} {title.get(num, '')}\n" + "\n".join(body) + more)
        bundle.lines.setdefault(spec_path, []).append((a + 1, end, f"the prompt: §{num}"))
        bundle.sections.append(num)
    rows = []
    for ident in ids_used(cases, req_meta):
        for i in definition_lines(lines, ident):
            if i in taken:
                continue
            head = table_header(lines, i)  # (a table row alone does not say what its columns are)
            if head is not None and head not in taken:
                taken |= {head, head + 1}
                rows.append(f"{head + 1}: {lines[head]}")
                bundle.lines.setdefault(spec_path, []).append((head + 1, head + 2, "the prompt: a table header"))
            taken.add(i)
            rows.append(f"{i + 1}: {lines[i]}")
            bundle.lines.setdefault(spec_path, []).append((i + 1, i + 1, f"the prompt: {ident}"))
    if rows:
        parts.append(f"#### `{rel}`: the lines that define the ids these tests use\n" + "\n".join(rows))
    return "\n\n".join(parts)


def subs(lines: list[str]) -> list[tuple[str, int, int]]:
    """(name, first line index, last line index) of each task / function of tb_top."""
    out = []
    for i, ln in enumerate(lines):
        m = topapi._SUB.match(ln)
        if not m or re.search(r"\bextern\b", ln):
            continue
        name = re.search(rf"\b{m.group(1)}\b\s+(?:[\w:\[\]\s]+?\s+)?(\w+)\s*[(;]", ln)
        if not name:
            continue
        j = i + 1
        while j < len(lines) and not topapi._END_SUB.match(lines[j]):
            j += 1
        out.append((name.group(1), i, j))
    return out


def _bodies(top_path: Path, rel: str, pick: list[tuple[str, int, int]], lines: list[str], limit: int, bundle: Bundle) -> str:
    parts, size = [], 0
    for name, i, j in pick:
        block = lines[i:j + 1]
        chars = sum(len(x) + 1 for x in block)
        if size + chars > limit:
            continue
        size += chars
        parts.append(f"#### `{rel}` lines {i + 1}–{j + 1}: {name}\n```systemverilog\n" + "\n".join(block) + "\n```")
        bundle.lines.setdefault(top_path, []).append((i + 1, j + 1, f"the prompt: {name}"))
        bundle.sections.append(name)
    return "\n\n".join(parts)


def _env(top) -> list[tuple[Path, str]]:
    """`top`: one (path, name) or the environment's files (tb_top.sv and its component files)."""
    return [top] if isinstance(top, tuple) else list(top or [])


def common(top, tests: list[Path]) -> Bundle:
    """The bodies of the environment's tasks / functions (tb_top.sv and its component files) the tests written so far call most (in 2 tests
    or more), up to BODY_CHARS: the same for every writer of a run — given right after the digest, so the prompt cache shares them."""
    bundle = Bundle()
    calls: dict[str, int] = {}
    for t in tests:
        try:
            used = set(re.findall(r"\b([A-Za-z_]\w*)\s*\(", t.read_text(errors="replace")))
        except OSError:
            continue
        for n in used:
            calls[n] = calls.get(n, 0) + 1
    parts, left = [], BODY_CHARS
    for path, rel in _env(top):
        try:
            lines = path.read_text(errors="replace").splitlines()
        except OSError:
            continue
        pick = sorted((s for s in subs(lines) if calls.get(s[0], 0) >= 2), key=lambda s: -calls[s[0]])
        text = _bodies(path, rel, pick, lines, left, bundle)
        left -= len(text)
        if text:
            parts.append(text)
    if parts:
        bundle.text = ("## tb_top: the tasks / functions the tests use most (whole — in your context: do not Read them again)\n\n" + "\n\n".join(parts))
    return bundle


def body_part(top, rel_or_cases, cases=None, skip=None, bundle=None) -> str:
    """The bodies of the other environment tasks / functions these tests' text names. `body_part(path, rel, cases, skip, bundle)` (one file) or
    `body_part(files, cases, skip, bundle)`."""
    if cases is None or isinstance(cases, set):  # (files, cases, skip, bundle)
        files, cases, skip, bundle = _env(top), rel_or_cases, cases, skip
    else:
        files = [(top, rel_or_cases)]
    words = set(re.findall(r"\b[A-Za-z_]\w*\b", json.dumps(cases, ensure_ascii=False)))
    parts, left = [], BODY_CHARS // 2
    for path, rel in files:
        try:
            lines = path.read_text(errors="replace").splitlines()
        except OSError:
            continue
        text = _bodies(path, rel, [s for s in subs(lines) if s[0] in words and s[0] not in (skip or set())], lines, left, bundle)
        left -= len(text)
        if text:
            parts.append(text)
    return "\n\n".join(parts)


def build(*, cases: list[dict], req_meta: dict[str, dict], spec_files: list[tuple[Path, str]], top,
          example: tuple[Path, str] | None, skip: set[str] | None = None) -> Bundle:
    """The bundle for one writer: `spec_files` / `top` / `example`: (path, project-relative name); `skip`: the tb_top bodies `common` gave."""
    bundle = Bundle()
    out: list[str] = []
    for path, rel in spec_files:
        if path.suffix in (".md", ".txt") and (part := spec_part(path, rel, cases, req_meta, bundle)):
            out.append(part)
    if top and (part := body_part(_env(top), cases, skip or set(), bundle)):
        out.append("### tb_top: the tasks / functions these tests use (whole)\n\n" + part)
    if example is not None:
        try:
            ex = example[0].read_text(errors="replace")
        except OSError:
            ex = ""
        if ex and len(ex) <= EXAMPLE_CHARS:
            out.append(f"### An example: `{example[1]}` (written and reviewed in this testbench — its conventions, not its checks)\n"
                       f"```systemverilog\n{ex}\n```")
            bundle.lines.setdefault(example[0], []).append((1, len(ex.splitlines()), "the prompt: the example"))
    if out:
        bundle.text = ("## What these tests need (Q3TUI cut it from the files by code — it is in your context: do not Read it again; Read only "
                       "what is not here)\n\n" + "\n\n".join(out))
    return bundle
