"""Check activity of the plain testbench (the reference flow's `property_activity`, for `TC_CHECK`s): which checks of a test case ran, how often.

`gen.COMMON` makes every `TC_CHECK` count itself under `<file>:<line>` and `TC_REPORT` print `TC_CHECKS <tc> n=<k>` and one `TC_HIT <tc> <file>:<line> <n>`
per check that ran. A check that is not in the hits was never evaluated (a branch or loop the stimulus never reached): it checked nothing, like an
assertion whose antecedent never fired (vacuous). Code maps the hits to the test case file's checks and to the planned failure modes (the `// FM<k>:`
tag above a check), so the report can say which failure mode was never checked although the test passed."""

from __future__ import annotations

import re
from pathlib import Path

CHECKS = re.compile(r"^TC_CHECKS\s+(\S+)\s+n=(\d+)", re.M)
HIT = re.compile(r"^TC_HIT\s+(\S+)\s+(\S+):(\d+)\s+(\d+)", re.M)
SEED = re.compile(r"^TC_SEED\s+(\S+)\s+(-?\d+)", re.M)
CASES = re.compile(r"^TC_CASES\s+(\S+)\s+run=(\d+)\s+failed=(\d+)", re.M)
CASE_FAIL = re.compile(r"^TC_CASE_FAIL\s+(\S+)\s+(\S+)", re.M)
CASE_RAN = re.compile(r"^TC_CASE_RAN\s+(\S+)\s+(\S+)", re.M)
_CHECK = re.compile(r"`TC_CHECK\b")
_FM = re.compile(r"//\s*FM(\d+)\s*:")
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


def fm_checks(text: str) -> dict[int, int]:
    """FM number -> the line of the check it tags (the first `TC_CHECK` at or after the tag)."""
    lines = SV_TOKEN.sub(lambda m: m[0] if m[0].startswith("//") else " " + "\n" * m[0].count("\n"), text).splitlines()
    checks = set(checks_in(text))
    out: dict[int, int] = {}
    pending = set()
    for n, line in enumerate(lines, 1):
        if re.search(r"\b(?:endtask|endfunction)\b", line.partition("//")[0]):
            pending.clear()
        m = _FM.match(line[line.index("//"):]) if "//" in line else None
        if m:
            pending.add(int(m[1]))
        if n in checks:
            for k in pending:
                out.setdefault(k, n)
            pending.clear()
    return out


def parse(text: str, tc_id: str, tc_file: Path | None, failure_modes: list[str] | None = None) -> dict | None:
    """The activity of one test case from its log. None: the log has no `TC_CHECKS` line for it (a testbench built before the counters, or a run that
    never reached its report). `unreached`: the checks of its own file that never ran; `fm_unchecked`: the planned failure modes whose check never ran."""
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
        fms = fm_checks(src)
        out["fm_unchecked"] = [f"FM{k}" + (f" ({failure_modes[k - 1]})" if failure_modes and k <= len(failure_modes) else "")
                               for k, ln in sorted(fms.items()) if not reached(ln)]
    return out
