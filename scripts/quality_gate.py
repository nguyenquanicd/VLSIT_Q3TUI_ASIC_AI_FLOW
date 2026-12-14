#!/usr/bin/env python3
"""RTL quality gate run outside the Q3TUI flows (docs/guides/rtl-quality.md). It reads the RTL a project holds, changes nothing.

Checks of the project's RTL (`src/rtl/filelist.f`, else every `src/rtl/**/*.sv`):

1. rules  - Q3TUI's own rule checker (`q3tui.flows.rtl.lib.rules_check`, the profile the rtl step uses) on every file.
2. lint   - Verilator `--lint-only -Wall` on the whole design (skipped when `verilator` is not on PATH).
3. synth  - Yosys with the slang plugin: elaborate, `proc`, `check`; counts latches, driver conflicts and cells
            (skipped when `yosys` is not on PATH or has no slang plugin).

Writes, in the project's `reports/` folder:
- `quality_gate.md`   - the findings and the KPI table;
- `quality_gate.json` - the KPIs (for comparing runs: docs/guides/rtl-quality.md, "Measure");
- `quality_gate_changes.txt` - one `/change rtl ...` line per module with findings, ready to paste into the Q3TUI
  chat so the rtl flow fixes them through its normal change requests (nothing is edited here).

Usage, from the Q3TUI repository (its environment has the q3tui package):
    uv run python scripts/quality_gate.py <project dir> [--top <module>] [--profile default|project]
Exit code: 0 when no finding, 1 when there are findings, 2 on a usage error.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from collections import defaultdict
from pathlib import Path

from q3tui.flows.rtl.lib import rules_check as rc

INSTANCE = re.compile(r"^\s*([A-Za-z_]\w*)\s*(?:#\s*\(.*?\)\s*)?([A-Za-z_]\w*)\s*\(", re.M | re.S)
KEYWORDS = {"module", "if", "else", "case", "for", "while", "always", "always_ff", "always_comb", "assign", "function",
            "task", "begin", "end", "return", "initial", "generate", "foreach", "repeat", "assert", "property", "sequence"}


def rtl_files(project: Path) -> list[Path]:
    fl = project / "src" / "rtl" / "filelist.f"
    if fl.is_file():
        out = []
        for ln in fl.read_text().splitlines():
            s = ln.strip()
            if s and not s.startswith(("//", "#", "+", "-")):
                p = (project / s) if not Path(s).is_absolute() else Path(s)
                out.append(p.resolve())
        return out
    return sorted(p.resolve() for p in (project / "src" / "rtl").rglob("*.sv"))


def guess_top(files: list[Path]) -> str | None:
    """The one module no other file instantiates."""
    defined, used = [], set()
    for f in files:
        code = rc.strip_comments(f.read_text(errors="replace"))
        defined += re.findall(r"^\s*module\s+([A-Za-z_]\w*)", code, re.M)
        used |= {m.group(1) for m in INSTANCE.finditer(code) if m.group(1) not in KEYWORDS}
    tops = [m for m in defined if m not in used]
    return tops[0] if len(tops) == 1 else None


def check_rules(files: list[Path], profile: str) -> list[dict]:
    prof = rc.profile_for(["rtl_rule.md" if profile == "project" else "rtl_rule_default.md"])
    out = []
    for f in files:
        text = f.read_text(errors="replace")
        facts = rc.extract(text)
        for v in rc.check_source(text, facts.name or f.stem, prof, is_package=facts.kind == "package"):
            out.append({"tool": "rules", "rule": v.rule, "file": f.name, "line": v.line, "module": facts.name or f.stem,
                        "message": v.message})
    return out


def run(cmd: list[str], cwd: Path) -> tuple[int, str]:
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, errors="replace")
    return p.returncode, p.stdout + p.stderr


VL = re.compile(r"^%(Error|Warning)(?:-([A-Z0-9_]+))?:\s*(?:([^:\s]+):(\d+):(?:\d+:)?)?\s*(.*)$")


def check_lint(files: list[Path], top: str, work: Path, module_of: dict[str, str]) -> tuple[list[dict], str]:
    if not shutil.which("verilator"):
        return [], "skipped: verilator is not on PATH"
    rc_, text = run(["verilator", "--lint-only", "-Wall", "--timing", "--top-module", top, *map(str, files)], work)
    out = []
    for ln in text.splitlines():
        m = VL.match(ln)
        if not m or ln.startswith("%Error: Exiting due to"):
            continue
        sev, code, path, line, msg = m.groups()
        name = Path(path).name if path else ""
        out.append({"tool": "lint", "rule": f"verilator-{code or sev.upper()}", "file": name, "line": int(line) if line else None,
                    "module": module_of.get(name, top), "message": msg, "severity": sev.lower()})
    return out, f"verilator rc={rc_}"


def check_synth(files: list[Path], top: str, work: Path) -> tuple[list[dict], dict, str]:
    if not shutil.which("yosys"):
        return [], {}, "skipped: yosys is not on PATH"
    log = work / "yosys.log"
    script = f"read_slang {' '.join(map(str, files))} --top {top}; hierarchy -top {top}; proc; check; flatten; opt -fast; stat"
    rc_, text = run(["yosys", "-m", "slang", "-q", "-l", str(log), "-p", script], work)
    text = log.read_text(errors="replace") if log.is_file() else text
    if rc_ != 0 and "read_slang" in text and "ERROR" in text and "plugin" in text.lower():
        return [], {}, "skipped: yosys has no slang plugin"
    out = []
    for m in re.finditer(r"^Latch inferred for signal `([^']+)'.*$", text, re.M):
        out.append({"tool": "synth", "rule": "latch", "file": "", "line": None, "module": m.group(1).split(".")[0].lstrip("\\"),
                    "message": m.group(0).strip()})
    # a logic loop: the slang frontend reports an always_comb that does not assign a signal on every path (a latch) this way too;
    # one finding per loop, with the wire and the source line that `check` prints under it
    for m in re.finditer(r"^Warning: found logic loop in module (\S+?):?\n((?:[ \t]+.*\n?)*)", text, re.M):
        wire = re.search(r"wire \\?(\S+(?: \[\d+\])?) source: (\S+?):(\d+)", m.group(2))
        out.append({"tool": "synth", "rule": "logic-loop/latch", "file": Path(wire.group(2)).name if wire else "",
                    "line": int(wire.group(3)) if wire else None, "module": m.group(1).lstrip("\\"),
                    "message": f"combinational loop through `{wire.group(1)}`" if wire else "combinational loop"
                               " (an always_comb that does not assign the signal on every path, or a real loop)"})
    for m in re.finditer(r"^Warning: (multiple conflicting drivers.*|Drivers conflicting.*)$", text, re.M | re.I):
        out.append({"tool": "synth", "rule": "multiple-drivers", "file": "", "line": None, "module": top, "message": m.group(1).strip()})
    if rc_ != 0:
        err = next((ln for ln in text.splitlines() if ln.startswith("ERROR")), f"yosys rc={rc_}")
        out.append({"tool": "synth", "rule": "elaboration", "file": "", "line": None, "module": top, "message": err})
    # the design total: "Number of cells: N" (older Yosys) or "N cells" (newer); the last one printed is the top's
    stat = text[text.rfind("Printing statistics"):] if "Printing statistics" in text else text
    cells = re.findall(r"Number of cells:\s+(\d+)", stat) or re.findall(r"^\s+(\d+) cells$", stat, re.M)
    kpi = {"cells": int(cells[-1]) if cells else None}
    return out, kpi, f"yosys rc={rc_}"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("project", type=Path)
    ap.add_argument("--top", help="top module (default: the one module nothing instantiates)")
    ap.add_argument("--profile", choices=["default", "project"], default="default",
                    help="rule-checker profile: default (rtl_rule_default.md) or project (rtl_rule.md)")
    a = ap.parse_args()
    project = a.project.resolve()
    files = [f for f in rtl_files(project) if f.is_file()]
    if not files:
        print(f"no RTL under {project}/src/rtl", file=sys.stderr)
        return 2
    top = a.top or guess_top(files)
    if not top:
        print("cannot tell the top module: pass --top", file=sys.stderr)
        return 2
    module_of = {f.name: (rc.extract(f.read_text(errors="replace")).name or f.stem) for f in files}

    findings = check_rules(files, a.profile)
    with tempfile.TemporaryDirectory(prefix="q3tui_qg_") as tmp:
        work = Path(tmp)
        lint, lint_note = check_lint(files, top, work, module_of)
        synth, synth_kpi, synth_note = check_synth(files, top, work)
    findings += lint + synth

    by_tool = defaultdict(int)
    for f in findings:
        by_tool[f["tool"]] += 1
    lines_of_code = sum(len(f.read_text(errors="replace").splitlines()) for f in files)
    kpi = {"top": top, "files": len(files), "lines": lines_of_code, "rule_findings": by_tool["rules"],
           "lint_findings": by_tool["lint"], "synth_findings": by_tool["synth"], "total_findings": len(findings),
           "findings_per_kloc": round(1000 * len(findings) / max(lines_of_code, 1), 2), **synth_kpi,
           "lint": lint_note, "synth": synth_note, "profile": a.profile}

    reports = project / "reports"
    reports.mkdir(exist_ok=True)
    (reports / "quality_gate.json").write_text(json.dumps({"kpi": kpi, "findings": findings}, indent=2) + "\n")
    md = ["# RTL quality gate", "", f"Project: `{project.name}`, top `{top}`, {len(files)} file(s), {lines_of_code} lines.",
          f"Rule profile: {a.profile}. Lint: {lint_note}. Synthesis: {synth_note}.", "", "## KPI", "", "| KPI | Value |", "|---|---|"]
    md += [f"| {k} | {v} |" for k, v in kpi.items() if k not in ("lint", "synth", "profile")]
    md += ["", "## Findings", ""]
    if findings:
        md += ["| Tool | Rule | File:line | Module | Finding |", "|---|---|---|---|---|"]
        md += [f"| {f['tool']} | {f['rule']} | {f['file']}{':' + str(f['line']) if f['line'] else ''} | {f['module']} | "
               f"{f['message'].replace('|', '/')} |" for f in findings]
    else:
        md.append("None.")
    (reports / "quality_gate.md").write_text("\n".join(md) + "\n")

    per_module = defaultdict(list)
    for f in findings:
        per_module[f["module"]].append(f"{f['file']}{':' + str(f['line']) if f['line'] else ''} {f['rule']}: {f['message']}")
    changes = [f"/change rtl [rtl:{m}] Fix these quality-gate findings without changing the behaviour the spec defines: "
               + "; ".join(items) for m, items in sorted(per_module.items())]
    (reports / "quality_gate_changes.txt").write_text("\n".join(changes) + ("\n" if changes else ""))

    print(f"quality gate: {len(findings)} finding(s) (rules {by_tool['rules']}, lint {by_tool['lint']}, synth {by_tool['synth']}); "
          f"{lint_note}; {synth_note}")
    print(f"wrote {reports / 'quality_gate.md'}, quality_gate.json, quality_gate_changes.txt")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
