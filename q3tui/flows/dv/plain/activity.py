"""Check activity of the plain testbench (the reference flow's `property_activity`, for `TC_CHECK`s): which checks of a test case ran, how often.

`gen.COMMON` makes every `TC_CHECK` count itself under `<file>:<line>` and `TC_REPORT` print `TC_CHECKS <tc> n=<k>` and one `TC_HIT <tc> <file>:<line> <n>`
per check that ran. A check that is not in the hits was never evaluated (a branch or loop the stimulus never reached): it checked nothing, like an
assertion whose antecedent never fired (vacuous). Code maps the hits to the test case file's checks and to the planned failure modes (the `// FM<k>:`
tag above a check), so the report can say which failure mode was never checked although the test passed."""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path

CHECKS = re.compile(r"^TC_CHECKS\s+(\S+)\s+n=(\d+)", re.M)
HIT = re.compile(r"^TC_HIT\s+(\S+)\s+(\S+):(\d+)\s+(\d+)", re.M)
SEED = re.compile(r"^TC_SEED\s+(\S+)\s+(-?\d+)", re.M)
CASES = re.compile(r"^TC_CASES\s+(\S+)\s+run=(\d+)\s+failed=(\d+)", re.M)
CASE_FAIL = re.compile(r"^TC_CASE_FAIL\s+(\S+)\s+(\S+)", re.M)
CASE_RAN = re.compile(r"^TC_CASE_RAN\s+(\S+)\s+(\S+)", re.M)
_CHECK = re.compile(r"`TC_CHECK\b")
_FM_LIST = re.compile(r"\bFM\d+(?:\s*(?:/|,|&|\+|\.\.|-|–)\s*FM\d+)*")
_ROUTINE = re.compile(r"\b(?:task|function)\b[^;(]*?(\w+)\s*(?:[;(]|$)")
_END = re.compile(r"\b(?:endtask|endfunction)\b")
_WORD = re.compile(r"`?\b[A-Za-z_]\w*")
SV_TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*.*?\*/', re.S)
_DEFINE = re.compile(r"^\s*`define\b")


def checks_in(text: str) -> list[int]:
    """The line numbers (1-based) of the `TC_CHECK`s of a file (commented-out ones left out, and those in a `` `define ``: a macro's check
    counts itself at the line that uses the macro, never at its definition — rv32iv: 9 passing tests listed their `T4_CMP`-style macros as
    "never reached")."""
    out = []
    in_define = False
    clean = SV_TOKEN.sub(lambda m: " " + "\n" * m[0].count("\n"), text)
    for n, line in enumerate(clean.splitlines(), 1):
        starts = bool(_DEFINE.match(line))
        if not (in_define or starts) and _CHECK.search(line):
            out.append(n)
        in_define = (in_define or starts) and line.rstrip().endswith("\\")
    return out


def statement_end(lines: list[str], line: int) -> int:
    """The last line (1-based) of the `TC_CHECK(` call that starts on `line`: where its parentheses close (string literals skipped); the line
    itself when they do not close within 40 lines."""
    depth, started, in_str = 0, False, False
    for n in range(line, min(len(lines), line + 40) + 1):
        text = lines[n - 1]
        i = text.find("`TC_CHECK") if n == line else 0
        i = max(i, 0)
        while i < len(text):
            ch = text[i]
            if in_str:
                if ch == "\\":
                    i += 1
                elif ch == '"':
                    in_str = False
            elif ch == '"':
                in_str = True
            elif ch == "/" and text[i:i + 2] == "//":
                break
            elif ch == "(":
                depth, started = depth + 1, True
            elif ch == ")":
                depth -= 1
                if started and depth == 0:
                    return n
            i += 1
    return line


def _statement(lines: list[str], checks: list[int], line: int) -> str:
    """The text of the check a hit at `line` belongs to (the check whose statement holds that line), whitespace collapsed: "" if none."""
    at = max((c for c in checks if c <= line), default=None)
    return " ".join(lines[at - 1].split()) if at and statement_end(lines, at) >= line else ""


def fm_tags(comment: str) -> list[tuple[int, bool]]:
    """The failure modes one `//` comment tags, each with whether a colon follows (the form the writers are asked for). A comment may tag several:
    `// FM3/FM4: …`, `// FM1..FM3: …`, `// FM1: …; FM4: …`. A mention inside a sentence ("precondition for FM2: …") tags nothing."""
    out = []
    for m in _FM_LIST.finditer(comment):
        before = comment[2:m.start()].rstrip()
        colon = bool(re.match(r"\s*:", comment[m.end():]))
        if before and not (colon and before[-1] in ";.,|)"):
            continue
        nums = [int(n) for n in re.findall(r"FM(\d+)", m[0])]
        for sep, lo, hi in zip(re.findall(r"FM\d+\s*([^\sF]*)\s*(?=FM)", m[0]), nums, nums[1:]):
            if sep in ("..", "-", "–"):
                nums += range(lo + 1, hi)
        out += [(n, colon) for n in sorted(set(nums))]
    return out


def fm_comments(text: str) -> list[tuple[int, str]]:
    """(line, comment) of every real `//` comment of a file (not one inside a string or a block comment)."""
    return [(text.count("\n", 0, m.start()) + 1, m[0]) for m in SV_TOKEN.finditer(text) if m[0].startswith("//")]


def _routines(code: list[str], checks: set[int]) -> dict[str, list[int]]:
    """Each task / function of a file, and each macro, that checks something -> the lines its checks count at (the calls it makes to the file's
    other ones included). A macro's check counts where the macro is used: it has no line of its own (an empty list)."""
    bodies: dict[str, tuple[int, int]] = {}
    name, start = None, 0
    for n, line in enumerate(code, 1):
        if name is None and (m := _ROUTINE.search(line)):
            name, start = m[1], n
        if name is not None and _END.search(line):
            bodies[name], name = (start, n), None
    out: dict[str, list[int]] = {}

    def lines_of(r: str, seen: frozenset) -> list[int]:
        a, b = bodies[r]
        found = {n for n in range(a, b + 1) if n in checks}
        for n in range(a, b + 1):
            for w in set(_WORD.findall(code[n - 1])) & bodies.keys() - seen:
                found.update(lines_of(w, seen | {w}))
        return sorted(found)

    for r in bodies:
        if got := lines_of(r, frozenset({r})):
            out[r] = got
    macro = None
    for line in code:
        if m := re.match(r"\s*`define\s+(\w+)", line):
            macro = m[1]
        if macro and _CHECK.search(line):
            out["`" + macro] = []
        if not line.rstrip().endswith("\\"):
            macro = None
    return out


def unchecked(text: str, tc_id: str) -> list[str]:
    """What a test says it did not check (`<tc> UNCHECKED <what>` in its log), each once."""
    return list(dict.fromkeys(m[1].strip() for m in re.finditer(rf"^(?:{re.escape(tc_id)}[ \t]+)?UNCHECKED\b[ \t:]*(.*)$", text, re.M)))


@lru_cache(maxsize=8)
def _env_checkers(files: tuple[tuple[str, int, int], ...]) -> dict[str, list[str]]:
    code: list[str] = []
    checks: set[int] = set()
    where: dict[int, list[str]] = {}
    for name, _, _ in files:
        text = Path(name).read_text(errors="replace")
        raw, base = text.splitlines(), len(code)
        code += (SV_TOKEN.sub(lambda m: " " + "\n" * m[0].count("\n"), text) + "\n").splitlines()[:len(raw)]
        code += [""] * (base + len(raw) - len(code))
        for c in checks_in(text):
            checks.add(base + c)
            where[base + c] = [f"{Path(name).name}:{n}" for n in range(c, statement_end(raw, c) + 1)]
    return {r: [w for n in lines for w in where[n]] for r, lines in _routines(code, checks).items()}


def env_checkers(tb_dir: Path) -> dict[str, list[str]]:
    """The environment's tasks / macros that check something (tb_top.sv, env/*.svh: a scoreboard compare, `mon_check_all`) -> the `<file>:<line>`
    keys their checks count under."""
    from q3tui.flows.dv.plain.gen import env_files

    files = [f for f in env_files(tb_dir) if f.is_file()]
    return _env_checkers(tuple((str(f), f.stat().st_mtime_ns, f.stat().st_size) for f in files))


def fm_links(text: str, env: dict[str, list[str]] | None = None) -> tuple[dict[int, list], set[int]]:
    """(FM number -> where the check it tags is: lines of this file, or the environment's `<file>:<line>` keys; the FM numbers tagged in a
    routine with no check found behind the tag). `env`: `env_checkers`.

    A tag belongs to the first check at or after it in the same task / function: a `TC_CHECK`, a macro that checks, or a call of a helper
    (this file's or the environment's) that checks (then any of the helper's checks: which one catches the bug is not known). A tag inside the statement of a
    check is that check's. rv32iv: `// FM2: …` above `tcv_ill(…)`, whose body checks, read as a failure mode nobody checks."""
    code = SV_TOKEN.sub(lambda m: " " + "\n" * m[0].count("\n"), text).splitlines()
    raw = text.splitlines()
    checks = checks_in(text)
    routines: dict[str, list] = {**(env or {}), **_routines(code, set(checks))}
    ends = {c: statement_end(raw, c) for c in checks}
    tags: dict[int, list[tuple[int, bool]]] = {}
    for n, comment in fm_comments(text):
        tags.setdefault(n, []).extend(fm_tags(comment))
    sure: dict[int, list[int]] = {}  # (tagged with a colon; one without only when there is no other)
    weak: dict[int, list[int]] = {}
    loose: set[int] = set()
    pending: dict[int, bool] = {}
    inside = False

    def link(ks: dict[int, bool], lines: list[int]) -> None:
        for k, colon in ks.items():
            (sure if colon else weak).setdefault(k, lines)

    for n, line in enumerate(code, 1):
        head = _ROUTINE.search(line)
        inside = inside or bool(head)
        mine = {k: colon for k, colon in sorted(tags.get(n, []), key=lambda t: t[1])}
        within = next((c for c in checks if c < n <= ends[c]), None)
        if mine and within:
            link(mine, [within])
        else:
            pending.update(mine)
        if pending:
            if n in ends:
                link(pending, [n])
                pending = {}
            elif not head and not _DEFINE.match(line):
                called = next((w for w in _WORD.findall(line) if w in routines), None)
                if called:
                    link(pending, routines[called] or [n])
                    pending = {}
        if _END.search(line):
            loose |= pending.keys()
            pending, inside = {}, False
    if inside:
        loose |= pending.keys()
    links = {**weak, **sure}
    return links, loose - links.keys()


def parse(text: str, tc_id: str, tc_file: Path | None, failure_modes: list[str] | None = None) -> dict | None:
    """The activity of one test case from its log. None: the log has no `TC_CHECKS` line for it (a testbench built before the counters, or a run that
    never reached its report). `unreached`: the checks of its own file that never ran; `fm_unchecked`: the planned failure modes whose check never ran;
    `fm_unlinked` (when there are any): those with no check found behind their tag; `unchecked` (when there is any): what the test says it did not check."""
    m = next((m for m in CHECKS.finditer(text) if m.group(1) == tc_id), None)
    if m is None:
        return None
    hits: dict[str, int] = {}
    for h in HIT.finditer(text):
        if h.group(1) == tc_id:
            key = f"{Path(h.group(2)).name}:{h.group(3)}"
            hits[key] = hits.get(key, 0) + int(h.group(4))
    seeds = [int(s.group(2)) for s in SEED.finditer(text) if s.group(1) == tc_id]
    out = {"checks_run": int(m.group(2)), "hits": hits, "seeds": seeds}
    if said := unchecked(text, tc_id):
        out["unchecked"] = said
    cm = next((x for x in CASES.finditer(text) if x.group(1) == tc_id), None)
    if cm is not None:  # (a test with a case table / random cases: how many ran, which failed)
        out["cases"] = {"run": int(cm.group(2)), "failed": int(cm.group(3)),
                        "failed_ids": [x.group(2) for x in CASE_FAIL.finditer(text) if x.group(1) == tc_id]}
        ran = [x.group(2) for x in CASE_RAN.finditer(text) if x.group(1) == tc_id]
        if ran:  # (a testbench built before TC_CASE_RAN: unknown, not "none")
            out["cases"]["ran_ids"] = ran
    if tc_file is not None and tc_file.is_file():
        src = tc_file.read_text(errors="replace")
        lines = checks_in(src)
        mine = {int(k.rsplit(":", 1)[1]): v for k, v in hits.items() if k.rsplit(":", 1)[0] == tc_file.name}

        src_lines = src.splitlines()

        def hit(line: int) -> int:
            # (a check written over several lines: the simulator may give any line of the call — the hits on the lines of its own statement, not
            # those of the code after it: rv32iv's macro calls and helper calls below a check were counted as that check's)
            nxt = next((c for c in lines if c > line), 10**9)
            end = min(statement_end(src_lines, line), nxt - 1)
            return sum(v for ln, v in mine.items() if line <= ln <= end)

        # (a helper another test file defines too, behind the same `ifndef guard: only one copy is compiled, and its checks count at that
        # file's lines — rv32iv: TC-020's vw_check ran as tc_019's; a check of ours is reached when the same check ran there)
        text_lines = src.splitlines()
        ran_elsewhere: set[str] = set()
        for k, v in hits.items():
            name, ln = k.rsplit(":", 1)
            other = tc_file.parent / name
            if v and name != tc_file.name and other.is_file():
                o_lines = other.read_text(errors="replace").splitlines()
                ran_elsewhere.add(_statement(o_lines, checks_in("\n".join(o_lines)), int(ln)))
        ran_elsewhere.discard("")

        def reached(line: int) -> bool:
            return hit(line) > 0 or " ".join(text_lines[line - 1].split()) in ran_elsewhere

        out["checks"] = len(lines)
        out["unreached"] = [ln for ln in lines if not reached(ln)]
        links, _ = fm_links(src, env_checkers(tc_file.parent.parent))

        def label(k: int) -> str:
            return f"FM{k}" + (f" ({failure_modes[k - 1]})" if failure_modes and k <= len(failure_modes) else "")

        out["fm_unchecked"] = [label(k) for k, at in sorted(links.items()) if not any(hits.get(x) if isinstance(x, str) else reached(x) for x in at)]
        # (planned, and no check found behind its tag: whether it was checked is not known — said so, never guessed)
        if unlinked := [label(k) for k in range(1, len(failure_modes or []) + 1) if k not in links]:
            out["fm_unlinked"] = unlinked
    return out
