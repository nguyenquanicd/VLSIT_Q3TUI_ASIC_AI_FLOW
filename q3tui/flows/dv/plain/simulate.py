"""The plain testbench's runs: the `simulate` step's work when the testbench kind is `plain`.

The `tb` step compiled the testbench with the tool role `sim` (the simv is in build/sim/tb). Here every selected test case runs on its own with the tool role `run`
(`+TC=<tc_id>`), and the result is read from the log only: the test bench prints `TC_RESULT <tc_id> PASS|FAIL` (`TC_DETAIL <tc_id> FAIL: <msg>` for each failed
check). A test is PASS only when the simulator returned an accepted code and the log says PASS for it; no result line is a FAIL, never a guess. Every run that
happened is an entry of schemas/dv_evidence.json, `reports/dv_test_results.md` lists the tests; schemas/dv_test_results.json has every test's status while
they run (PENDING, RUNNING, then its result: the TUI's Tests tab). A failure is a finding about the DUT or the testbench, never a
reason to change the expected behavior.

A failed test whose log names an input file that exists nowhere in the project (a program list, a hex image, a golden export: `missing_inputs`) is BLOCKED, by
code: it is not triaged and nothing is handed back (the testbench cannot make those files), the step warns and lists them. Its other failures are judged once
the inputs exist."""

from __future__ import annotations

import hashlib
import json
import re
import threading
from pathlib import Path

from q3tui.flows.dv.plain import coverage as fcov
from q3tui.flows.spec.lib import artifacts

RESULT = re.compile(r"^TC_RESULT[ \t]+(\S+)[ \t]+(PASS|FAIL)[ \t\r]*$", re.M)
COUNTER = re.compile(r"^TC_CHECKS[ \t]+(\S+)[ \t]+n=([0-9]+)[ \t\r]*$", re.M)
# a log line saying a file could not be read: VCS (STASKW_CO), Icarus ($readmem / $fopen), Verilator, Questa, or the testbench's own message
_NOT_OPENED = re.compile(r"could not be opened|cannot open|can't open|unable to open|failed to open|could not open|not found|no such file|missing", re.I)
_FILE = re.compile(r"[\w$./{}-]*[\w}]\.(?:list|hex|mem|layout|bin|elf|dat|txt|vmem|coe|json|csv|f)\b")
DETAIL = re.compile(r"^TC_DETAIL\s+(\S+)\s+FAIL:\s*(.*)$", re.M)


def counter_problem(text: str, tc_id: str) -> str:
    counts = COUNTER.findall(text)
    if len(counts) != 1 or counts[0][0] != tc_id or len(re.findall(r"^TC_CHECKS\b", text, re.M)) != 1:
        return f"expected exactly one TC_CHECKS line for {tc_id}"
    if not counts[0][1].strip("0"):
        return "no check was evaluated: the test case reported a result without checking anything"
    return ""


def judge(text: str, returncode: int | None, ok_codes: list[int], tc_id: str) -> tuple[str, str]:
    """(status, note) of one run of one test case, from its log. It passes only when its checks and the simulator's exit status both pass
    (VER-08: a failed test case makes the simulator exit non-zero — the note is then the failed checks, not the exit code); a test case that
    ran to its report without evaluating a single check checked nothing: FAIL."""
    results = RESULT.findall(text)
    if len(re.findall(r"^TC_RESULT\b", text, re.M)) > 1:
        return "FAIL", f"duplicate TC_RESULT lines for a single run of {tc_id}"
    details = [d.group(2).strip() for d in DETAIL.finditer(text) if d.group(1) == tc_id]
    if results == [(tc_id, "FAIL")] or details:
        return "FAIL", "; ".join(details[:3]) or "the test case reported FAIL"
    if returncode not in ok_codes:
        return "FAIL", f"simulator exit code {returncode}"
    if results != [(tc_id, "PASS")]:
        return "FAIL", f"no TC_RESULT line for {tc_id} in the log"
    if why := counter_problem(text, tc_id):
        return "FAIL", why
    from q3tui.flows.dv.plain import activity
    if DETAIL.search(text) or activity.CASE_FAIL.search(text) or any(int(c[3]) for c in activity.CASES.finditer(text)):
        return "FAIL", "failed row in a test reporting PASS"
    rows = [m[2] for m in activity.CASE_RAN.finditer(text) if m[1] == tc_id]
    summaries = activity.CASES.findall(text)
    if (summaries or rows) and (not rows or len(set(rows)) != len(rows) or summaries != [(tc_id, str(len(rows)), "0")]):
        return "FAIL", "inconsistent TC_CASES or TC_CASE_RAN evidence"
    return "PASS", ""


def missing_inputs(text: str, root: Path, _seen: dict | None = None) -> list[str]:
    """The input files a test's log says it could not read and that exist nowhere under the project (by name: a testbench that probes a few relative
    paths for a file that is there is not missing anything). When the log has the testbench's own failure lines (TC_DETAIL), only those count: a file it
    probes and goes on without (an optional `.xskip`, the simulator's "Cannot open file" warning) is not why the test failed."""
    seen = {} if _seen is None else _seen  # name → found (one walk of the project per name)
    out: dict[str, str] = {}  # name → the first path the log gave for it
    lines = text.splitlines()
    details = [x for x in lines if DETAIL.search(x)]
    for line in details or lines:
        if not _NOT_OPENED.search(line):
            continue
        for path in _FILE.findall(line):
            name = Path(path).name
            if name.startswith(".") or "/" in path and path.rsplit("/", 1)[1].startswith("."):  # (".hex/.act1.hex": a list of suffixes, not a file)
                continue
            if name not in seen:
                seen[name] = Path(path).is_absolute() and Path(path).is_file() or _found(root, name)
            if not seen[name]:
                out.setdefault(name, path)
    return list(out.values())


def unbuilt_inputs(project) -> dict[str, list[str]]:
    """The tests whose input files the prepare step has not made (schemas/sw_manifest.json: `not built` — its tools are missing — or files `missing`):
    one of them that fails is blocked on those files, not a failure to triage. rv32iv: without a RISC-V toolchain the system tests stopped on "a required
    plusarg is missing" (no file named in the log), went to the triage and came back as a question (SIM8)."""
    man = artifacts.read(project, "sw_manifest.json") or {}
    return {t["tc_id"]: list(t.get("missing") or t.get("files") or []) or ["(the prepare step's files)"]
            for t in man.get("tests") or [] if isinstance(t, dict) and t.get("tc_id") and t.get("status") in ("not built", "missing")}


def test_plusargs(project) -> dict[str, tuple[list[str], Path | None]]:
    """tc → (the plusargs of its run, a file of more that the build wrote), from prepare's manifest: a value naming a file of prog_dir becomes its
    absolute path (the run's folder is not prog_dir)."""
    man = artifacts.read(project, "sw_manifest.json") or {}
    prog = project.root / (man.get("prog_dir") or "build/tb/programs")
    out: dict[str, tuple[list[str], Path | None]] = {}
    for t in man.get("tests") or []:
        if not isinstance(t, dict) or not t.get("tc_id"):
            continue
        args = []
        for a in t.get("plusargs") or []:
            a = str(a).strip()
            if not a:
                continue
            a = a if a.startswith("+") else "+" + a
            k, eq, v = a.partition("=")
            args.append(f"{k}={prog / v}" if eq and v and not v.startswith("/") and (prog / v).is_file() else a)
        f = prog / t["plusargs_file"] if t.get("plusargs_file") else None
        if args or f:
            out[t["tc_id"]] = (args, f)
    return out


def _run_args(given: tuple[list[str], Path | None] | None) -> list[str]:
    """A test's plusargs as its run gets them: the manifest's, then the file's (read now: the build may have changed it)."""
    import shlex

    if not given:
        return []
    args, f = given
    more = shlex.split(f.read_text(errors="replace")) if f and f.is_file() else []
    return [*args, *more]


RUN_KEYS = ("files", "external", "plusargs", "plusargs_file")  # (the fields of a test's manifest entry its run depends on)
# the files tb writes that list the selected tests — a new test changes them, not what another test runs: tb_tests.svh / tb_run.svh
# (gen.write_framework) and run.sh (the shell script for you, one line per test; simulate runs through the tool roles — rv32iv: each batch
# rewrote it and every test ran again)
LISTS = ("tb_tests.svh", "tb_run.svh", "run.sh")


def fingerprints(project, lay, cases: list[dict], tools, sw_dir: Path | None) -> dict[str, str]:
    """tc → a digest of what its run depends on: the RTL; the testbench but the tests (src/tb without tests/ and the generated test lists); the
    sources of the programs (`sw_dir`) and the manifest's prog_dir; the simulator's compile and run commands — shared — and the test's own file,
    its manifest entry's files and plusargs (`RUN_KEYS`), the files it lists and the files its plusargs name (with the files they name). A test that passed with the same digest would run the same
    again: `run` keeps its result (tb.rerun_passed: False)."""
    from q3tui.flows.dv.plain import gen as tb_gen
    from q3tui.flows.dv.plain.plan import file_name

    def add(h, p: Path) -> None:
        h.update(str(p).encode() + b"\0" + (p.read_bytes() if p.is_file() else b"<missing>") + b"\0")

    shared = hashlib.sha256(b"plain-dv:single-report-v2")
    planned = {c["tc_id"]: c for c in (artifacts.read(project, "test_plan.json") or {}).get("test_cases", [])}
    for src in [*project.spec_documents(), lay.rtl / "filelist.f", *(lay.schemas / f for f in
                ("structured_spec.json", "final_config.json", "dv_spec.json", fcov.MODEL))]:
        add(shared, src)
    # Ordinary batch growth leaves previous cases reusable. A hand-edited runner does not.
    for name, expected in (("tb_tests.svh", tb_gen.tests_include(cases)), ("tb_run.svh", tb_gen.run_body(cases))):
        path = lay.tb / name
        if not path.is_file() or path.read_text() != expected:
            add(shared, path)
    tests_dir = lay.tb / "tests"
    tb = sorted(p for p in lay.tb.rglob("*") if p.is_file() and tests_dir not in p.parents and p.name not in LISTS) if lay.tb.is_dir() else []
    sw = sorted(p for p in sw_dir.rglob("*") if p.is_file() and "__pycache__" not in p.parts) if sw_dir and sw_dir.is_dir() else []
    for f in [*tb_gen.rtl_files(project.root, lay.rtl), *tb, *sw]:
        add(shared, f)
    man = artifacts.read(project, "sw_manifest.json") or {}
    shared.update(str(man.get("prog_dir") or "").encode())  # (only what a run reads: the summary, notes and statuses are prepare's words — rv32iv:
    # each prepare rewrote its summary and every test ran again; the built files and the sources are hashed themselves)
    for r in ("sim", "run"):  # (the compile role is `sim`: it was looked up as "compile", so a changed compile command kept every result)
        if r in tools.roles:
            shared.update(r.encode() + tools.roles[r].model_dump_json().encode())
    base = shared.hexdigest()
    prog = project.root / (man.get("prog_dir") or "build/tb/programs")
    entries = {t["tc_id"]: t for t in man.get("tests") or [] if isinstance(t, dict) and t.get("tc_id")}
    plus = test_plusargs(project)
    out = {}
    for c in cases:
        tc = c["tc_id"]
        h = hashlib.sha256(base.encode())
        h.update(json.dumps(planned.get(tc), sort_keys=True).encode())
        add(h, tests_dir / file_name(c))
        e = entries.get(tc) or {}
        h.update(json.dumps({k: e.get(k) for k in RUN_KEYS}, sort_keys=True, default=str).encode())
        args, more = plus.get(tc) or ([], None)
        named = [Path(a.partition("=")[2]) for a in args if a.partition("=")[2].startswith("/")]
        for f in [*(prog / x for x in [*(e.get("files") or []), *(e.get("external") or [])]), *named, *([more] if more else [])]:
            add(h, f)
        out[tc] = h.hexdigest()[:16]
    return out


def log_digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def current_fingerprints(engine, lay, cases, tools):
    prep = next((x for x in engine.pipeline_steps if x.kind == "dv_prepare"), None)
    return fingerprints(engine.project, lay, cases, tools, prep.sw_dir(engine) if prep else None)


def shared_failure(failed: list[tuple[str, str]], ran: int) -> str:
    """The failure message (numbers and case labels aside) that most of the tests run share, or "": a fault of what they all use (a monitor, a
    model, the environment), so the batches still to build would fail on it too — it is judged now, not after the last batch (rv32iv: a stale
    monitor rule failed 184 of 203 tests, and two more batches were built and run before the triage saw it)."""
    from collections import Counter

    sig: Counter = Counter()
    for _, note in failed:
        sig.update({re.sub(r"\d+", "N", re.sub(r"^\[[^\]]*\]\s*", "", x.strip())) for x in (note or "").split(";") if x.strip()})
    if not sig:
        return ""
    msg, n = sig.most_common(1)[0]
    return msg if n >= 5 and 2 * n >= ran else ""


def _found(root: Path, name: str) -> bool:
    """A file of that name somewhere in the project, its internal state (.q3tui/: backups) left out."""
    import os

    for _d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x != ".q3tui"]
        if name in files:
            return True
    return False


def _hand_blocked(step, ctx, blocked: list[tuple[str, list[str]]]) -> bool:
    """A blocked test's missing files are the `prepare` step's to make (when this flow has it and its tools are there): a change request scoped to the
    test. Files prepare listed as only yours to provide, a prepare that cannot build, or the same test sent back too often: a warning only. True: sent."""
    engine = ctx.engine
    if not blocked or "prepare" not in engine.by_name:
        return False
    from q3tui.steps.common import scoped

    man = artifacts.read(engine.project, "sw_manifest.json") or {}
    if man and not man.get("built"):
        ctx.emit("warning", message="simulate: the blocked tests wait for the prepare step's tools: " + "; ".join(man.get("problems") or []))
        return False
    external = {t["tc_id"]: set(t.get("external") or []) for t in man.get("tests") or []}
    meta = engine.state.step_meta.setdefault(step.name, {})
    hist: dict = meta.setdefault("prepare_history", {})
    sent = False
    for tc, files in blocked:
        mine = [f for f in files if Path(f).name not in {Path(e).name for e in external.get(tc, ())}]
        if not mine:
            ctx.emit("warning", message=f"simulate {tc}: waits for files only you can provide: {', '.join(files[:4])}")
            continue
        if hist.get(tc, 0) >= engine.project.cfg.pipeline.escalate_after_repeats:
            ctx.emit("warning", message=f"simulate {tc}: prepare did not make {', '.join(mine[:4])} after {hist[tc]} request(s): see the prepare step")
            continue
        hist[tc] = hist.get(tc, 0) + 1
        engine.request_change("prepare", scoped("prepare", tc, f"From the simulation ({tc}): the test could not read {', '.join(mine)}: make them, in the folder "
                                                               "and the format the testbench reads"))
        ctx.emit("log", message=f"simulate {tc}: missing input files → prepare")
        sent = True
    return sent


LIVE = "dv_test_results.json"
ACTIVITY = "dv_check_activity.json"  # per test: the checks that ran, the ones never reached, the failure modes never checked, the seeds


def write_activity(path: Path, cases: list[dict], acts: dict[str, dict], status: dict[str, str]) -> None:
    from q3tui.core.project import write_json

    rows = []
    for c in cases:
        a = acts.get(c["tc_id"])
        rows.append({"tc_id": c["tc_id"], "status": status.get(c["tc_id"], "NOT_RUN"), **({"recorded": False} if a is None else {"recorded": True, **a})})
    write_json(path, {"tests": rows, "at": artifacts.now()})


FINAL =("PASS", "FAIL", "TIMEOUT", "BLOCKED", "ERROR")


class _Live:
    """schemas/dv_test_results.json: every selected test of a run, PENDING → RUNNING → its result, rewritten at each change (the TUI's Tests tab reads it
    while the tests run). `last`: the test's result in the run before; `est_s`: its time then (the last run that finished it; without this file yet, the
    evidence's); `jobs` / `order`: the slots and the order the tests start in (the TUI's time left); `pid`: the process that writes it (a run that is
    killed leaves PENDING / RUNNING tests and no `ended`: the TUI shows them as not run once that process is gone). `passed`: the version of the
    project (Q3TUI's history, core/history.py) the test last passed with, {rev, at}: kept while it does not pass (the triage's "what changed since")."""

    def __init__(self, path: Path, cases: list[dict], jobs: int = 1, order: list[str] | None = None):
        import os

        try:
            old = json.loads(path.read_text()) if path.is_file() else {}
        except ValueError:
            old = {}
        before = {t.get("tc_id"): t for t in old.get("tests") or [] if isinstance(t, dict)}
        if not before:
            try:
                ev = json.loads((path.parent / "dv_evidence.json").read_text())
            except (OSError, ValueError):
                ev = {}
            before = {e.get("name"): {"est_s": e.get("duration_s")} for e in ev.get("entries") or [] if isinstance(e, dict) and e.get("kind") == "run"}

        def last(t: dict) -> str | None:
            return t.get("status") if t.get("status") in FINAL else t.get("last")

        def est(t: dict) -> float | None:
            return t["duration_s"] if t.get("status") in FINAL and t.get("duration_s") is not None else t.get("est_s")

        self.path = path
        self.data = {"schema_version": 1, "pid": os.getpid(), "started": artifacts.now(), "ended": None, "jobs": jobs,
                     "order": order or [c["tc_id"] for c in cases],
                     "tests": [{"tc_id": c["tc_id"], "name": c.get("name", ""), "req_ids": c.get("req_ids") or [], "status": "PENDING", "note": "", "log": "",
                                "t0": None, "duration_s": None, "last": last(before.get(c["tc_id"], {})), "est_s": est(before.get(c["tc_id"], {})),
                                "passed": before.get(c["tc_id"], {}).get("passed")}
                               for c in cases]}
        self.by_id = {t["tc_id"]: t for t in self.data["tests"]}
        self.write()

    def set(self, tc: str, **kw) -> None:
        self.by_id[tc].update(kw)
        self.write()

    def close(self) -> None:
        for t in self.data["tests"]:
            if t["status"] in ("PENDING", "RUNNING"):
                t["status"], t["note"] = "NOT_RUN", "the run stopped before this test finished"
        self.data["ended"] = artifacts.now()
        self.write()

    def write(self) -> None:
        import os

        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + ".tmp")  # (whole or not at all: the TUI reads it while it changes)
        tmp.write_text(json.dumps(self.data, indent=2) + "\n")
        os.replace(tmp, self.path)


def not_run(project) -> int:
    """The tests of the last finished run that did not run (NOT_RUN; PENDING / RUNNING of a run whose process is gone). 0 while a run goes on."""
    import os

    try:
        data = json.loads((project.schemas_dir / LIVE).read_text())
    except (OSError, ValueError):
        return 0
    gone = False
    if not data.get("ended"):
        try:
            os.kill(int(data.get("pid")), 0)
            return 0  # (a run is going on)
        except PermissionError:
            return 0
        except (OSError, TypeError, ValueError):
            gone = True
    return sum(1 for t in data.get("tests") or [] if isinstance(t, dict)
               and (t.get("status") == "NOT_RUN" or (gone and t.get("status") in ("PENDING", "RUNNING"))))


def bad_before(path: Path, ids: set[str]) -> dict[str, str]:
    """The tests that did not pass (FAIL / BLOCKED) in the run before, from its status file: a test that run did not finish (stopped, killed)
    counts with its result before that. They run first."""
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    out = {}
    for t in data.get("tests") or []:
        st = t.get("status") if t.get("status") in FINAL else t.get("last")
        if st in ("FAIL", "BLOCKED") and t.get("tc_id") in ids:
            out[t["tc_id"]] = st
    return out


def _hand_unchecked(step, ctx, acts: dict[str, dict], status: dict[str, str]) -> bool:
    """A passing test that did not do what its plan says goes back to tb, scoped to it: planned cases that never ran (no run reached their
    `TC_CASE`) and planned failure modes whose check never ran. Code reads both from the log, no LLM; rv32iv: TC-001's case c5 was in a dead
    branch and the reviewer only called it a `should`. One that logs UNCHECKED has no expected value to check against: it goes to the planner,
    who finds the value or asks you (aes TC-027: the plan itself said "UNCHECKED if not pinned"; a writer could only have copied the DUT's
    number). Both bounded per test by pipeline.escalate_after_repeats, then a warning."""
    from q3tui.steps.common import scoped

    engine, project = ctx.engine, ctx.project
    tb = next((s.name for s in engine.pipeline_steps if s.kind == "dv_tb"), None)
    if tb is None:
        return False
    planned = {c["tc_id"]: c for c in (artifacts.read(project, "test_plan.json") or {}).get("test_cases") or []}
    rows = {tc: [r.get("id") for r in c.get("rows") or [] if r.get("id")] for tc, c in planned.items()}
    testplan = next((s.name for s in engine.pipeline_steps if s.kind == "dv_testplan"), None)
    limit = project.cfg.pipeline.escalate_after_repeats
    hist: dict = engine.state.step_meta.setdefault(step.name, {}).setdefault("unchecked_history", {})
    sent = False
    for tc, a in acts.items():
        if status.get(tc) != "PASS":
            continue  # (a failing test goes to the triage)
        said, key = a.get("unchecked") or [], f"{tc} UNCHECKED"
        if not said:
            hist.pop(key, None)
        elif testplan is None or hist.get(key, 0) >= limit:
            ctx.emit("warning", message=f"simulate {tc}: passes, but logs UNCHECKED: {'; '.join(said[:4])}" + (
                f" (sent back {hist[key]} time(s))" if hist.get(key) else "") + " — sign-off stays blocked: its test plan needs the expected value")
        else:
            hist[key] = hist.get(key, 0) + 1
            text = (f"From the simulation: {tc} passes but logs UNCHECKED — {'; '.join(said[:8])}{' …' if len(said) > 8 else ''}. It had no expected "
                    "value for these. Give each one from the spec, the parameters or an answer. When none of them gives it, ask for it in a question; "
                    "a number measured on this DUT is never the expected value (the DUT would be checked against itself). Without a value, plan only "
                    f"what can be checked and say what is not verified. {tc} must check all it plans: no row or description may allow UNCHECKED.")
            group = (planned.get(tc) or {}).get("group")
            engine.request_change(testplan, scoped(testplan, group, text) if group else text)
            ctx.emit("log", message=f"simulate {tc}: passes with {len(said)} value(s) UNCHECKED → testplan")
            sent = True
        ran = (a.get("cases") or {}).get("ran_ids")
        unrun = [r for r in rows.get(tc, []) if r not in (ran or [])]
        fms = a.get("fm_unchecked") or []
        if not unrun and not fms:
            hist.pop(tc, None)
            continue
        what = ([f"planned case(s) {', '.join(unrun)} never ran: no run reaches their `TC_CASE` (a case id only in a branch no run takes is not "
                 "a run) — give each its own run with its stimulus and checks"] if unrun else []) + \
               ([f"the check of planned failure mode(s) {'; '.join(fms)} never ran: put it where every run of that failure mode reaches it"] if fms else [])
        if hist.get(tc, 0) >= limit:
            ctx.emit("warning", message=f"simulate {tc}: passes, but " + "; ".join(what) + f" (sent back {hist[tc]} time(s): see the tb step)")
            continue
        hist[tc] = hist.get(tc, 0) + 1
        engine.request_change(tb, scoped(tb, tc, f"From the simulation ({tc}, PASS): " + "; ".join(what)))
        ctx.emit("log", message=f"simulate {tc}: passes without doing all its plan ({len(unrun)} case(s), {len(fms)} failure mode(s) unchecked) → tb")
        sent = True
    return sent


def plan_cases(project) -> list[dict]:
    """The selected test cases of the testbench, with the compile status the `tb` step recorded."""
    plan = artifacts.read(project, "selected_testplan.json") or {}
    return [c for c in plan.get("test_cases", []) if c.get("selected")]


def missing_input(engine) -> str | None:
    from q3tui.eda.base import ToolUnavailable
    from q3tui.eda.tools import available, binary_of, load_tools

    p = engine.project
    plan = artifacts.read(p, "selected_testplan.json")
    if not plan:
        return "the testbench is not built yet (step tb: schemas/selected_testplan.json)"
    status = (plan.get("compile_check") or {}).get("status")
    if status == "skipped":
        return "the testbench was not compiled with the RTL (no RTL in src/rtl: run the rtl flow, then step tb again): nothing can be simulated"
    if status != "pass":
        return "the testbench does not compile with the RTL (see step tb): nothing can be simulated"
    try:
        tools = load_tools(p.cfg, p.root)
    except ToolUnavailable as exc:
        return str(exc)
    if "run" not in tools.roles:
        return "no tool for role 'run': add roles.run to config/tools.json (the command that runs the simv with +TC={tc}); `q3tui tools init` writes one to start from"
    if not available(tools, "run"):
        return f"the tool '{binary_of(tools.roles['run'])}' (role 'run') was not found (check config/tools.json, modules / setup_script)"
    return None


async def _fresh_simv(ctx, tools, lay, cases: list[dict]) -> None:
    """The simv must be the RTL and the testbench as they are now: one compiled from other sources (no stamp, or the RTL / testbench changed since —
    by a flow, or by hand) is compiled again before any test runs, so no test runs an old design (rv32iv_sm: ten rounds on a simv older than the fix)."""
    import anyio

    from q3tui.flows.dv.plain import gen as tb_gen
    from q3tui.flows.dv.plain.tb import compile_simv
    from q3tui.pipeline.base import StepFailed

    project, work = ctx.project, lay.sim / "tb"
    now = tb_gen.sources_hash(project.root, lay.tb, lay.rtl)
    built = tb_gen.read_stamp(work)
    # (also the compile command: a `sim` role changed in config/tools.json — its debug option dropped for a `sim_debug` role — is another build)
    same_cmd = tb_gen.read_stamp_cmd(work) == tools.roles["sim"].cmd
    if built == now and same_cmd:
        return
    ctx.emit("log", message="simulate: the simv " + ("was compiled with another compile command than the `sim` role's now" if built == now else
                                                     "was compiled from other sources than the RTL and testbench now" if built else
                                                     "has no record of what it was compiled from") + ": compiling it again")
    res = await anyio.to_thread.run_sync(lambda: compile_simv(tools, project, lay, cases))
    if not res.ok or res.errors:
        errs = "; ".join(f"{d.file}:{d.line}: {d.message}" if d.file else d.message for d in res.errors[:5])
        raise StepFailed(f"the testbench no longer compiles with the RTL as it is now ({errs or res.summary}; {project.rel(Path(res.log_path)) if res.log_path else ''}): "
                         "run step tb (its compile check fixes the testbench, or names the RTL problem)")


KEPT = "kept: passed before, nothing its run depends on changed since"


def _unchanged(path: Path, fps: dict[str, str], work: Path, entries: dict) -> set[str]:
    """The tests whose last result is PASS with the digest they have now (`fingerprints`): their run would be the same."""
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return set()
    out = set()
    for t in data.get("tests") or []:
        if not isinstance(t, dict) or t.get("tc_id") not in fps:
            continue
        st = t.get("status") if t.get("status") in FINAL else t.get("last")
        tc, passed = t["tc_id"], t.get("passed") or {}
        if st == "PASS" and passed.get("fp") == fps[tc] and entries.get(tc, {}).get("status") == "PASS":
            log = work / f"run_{tc}.log"
            if log.is_file() and passed.get("log_digest") == log_digest(log.read_text(errors="replace")):
                out.add(tc)
    return out


STOP_WORTH_S = 300  # a test that fails again after its fix stops the others only when they would take longer than this (by the run before)
UNKNOWN_EST_S = 60  # the time assumed for a test with no run before, when no other test has one either


async def run(step, ctx) -> None:
    import anyio

    from q3tui.eda.tools import ToolBroken, broken, load_tools, run_role
    from q3tui.flows.dv.uvm import evidence as ev
    from q3tui.pipeline.base import StepFailed

    engine, project = ctx.engine, ctx.project
    lay = step.lay(engine)
    cases = plan_cases(project)
    if not cases:
        raise StepFailed("schemas/selected_testplan.json has no selected test case (step tb)")
    tools = load_tools(ctx.cfg, project.root)
    work = lay.sim / "tb"
    fps = current_fingerprints(engine, lay, cases, tools)
    earlier = ev.last_runs(project)
    keep = _unchanged(lay.schemas / LIVE, fps, work, earlier) if not ctx.cfg.tb.rerun_passed and not ctx.regenerate else set()
    from q3tui.flows.dv.plain import gen
    if (len(keep) < len(cases) or gen.read_stamp(work) != gen.sources_hash(project.root, lay.tb, lay.rtl)
            or gen.read_stamp_cmd(work) != tools.roles["sim"].cmd):
        from q3tui.flows.dv import debug

        if hint := debug.build_hint(project, tools):
            ctx.emit("log", message=hint)
        await _fresh_simv(ctx, tools, lay, cases)
        # Compilation can regenerate the filelist. Bind new results to what the simulator actually read.
        built_fps = current_fingerprints(engine, lay, cases, tools)
        keep = {tc for tc in keep if fps[tc] == built_fps[tc]}
        fps = built_fps
    if keep:
        ctx.emit("log", message=f"simulate: {len(keep)} test(s) passed before and nothing their run depends on changed since (RTL, testbench, their "
                                "test, programs): their results are kept, not run again (tb.rerun_passed runs every test)")
    ok_codes = list(tools.roles["run"].ok_returncodes)
    rows, failed, blocked, timed_out, not_run, seen = [], [], [], [], [], {}
    unbuilt = unbuilt_inputs(project)
    plusargs = test_plusargs(project)  # (prepare's: what each test's run gets)
    in_cmd = "{plusargs}" in tools.roles["run"].cmd
    done: dict[str, tuple] = {}  # tc → (res, status, note, missing, broken)
    acts: dict[str, dict] = {}  # tc → the checks that ran (activity.parse), for the passing and failing runs
    covs: dict[str, dict | None] = {}  # tc → its functional coverage (coverage.parse; None: it did not pass)
    limiter = anyio.CapacityLimiter(ctx.cfg.tb.sim_jobs())  # (tests at once: tb.sim_parallel, default 80 % of the cores)
    # the tests that failed in the run before (a fix was made for them) run first; one that fails again stops the others (killed, or not started):
    # the fix loop goes on with what failed, the tests that failed before still finish (their results go to the same triage)
    meta = engine.state.step_meta.setdefault(step.name, {})
    meta.pop("failed_before", None)  # (kept here once: the status file says it, also after a run that was killed)
    before = bad_before(lay.schemas / LIVE, {c["tc_id"] for c in cases})
    order = [c for c in cases if c["tc_id"] in before] + [c for c in cases if c["tc_id"] not in before]
    # the version of the project the tests run on (Q3TUI's history; a new one only for changes made outside a step): a test that passes keeps it,
    # the triage of a later failure is told what changed since
    rev = engine.record_version(f"{engine.flow.name} · {step.name}: starts (changes made outside a step)", step.name)
    live = _Live(lay.schemas / LIVE, cases, ctx.cfg.tb.sim_jobs(), [c["tc_id"] for c in order])
    halt, abort, again = threading.Event(), threading.Event(), []  # (halt: the tests that did not fail before stop; abort: all of them)

    def why() -> str:
        return f"{again[-1]} failed again after its fix (the fix loop goes on first)" if halt.is_set() and again and not abort.is_set() else "the run was stopped"
    if before:
        ctx.emit("log", message=f"simulate: {', '.join(before)} did not pass in the run before: they run first")

    async def one(c: dict) -> None:
        import time

        tc = c["tc_id"]
        first = tc in before
        if tc in keep:
            prev = live.by_id[tc]
            done[tc] = (None, "PASS", KEPT, [], None)
            live.set(tc, status="PASS", note=KEPT, duration_s=prev.get("est_s"), kept=True)
            return
        async with limiter:
            if halt.is_set() and not first:
                done[tc] = (None, "NOT_RUN", f"not run: {why()}", [], None)
                live.set(tc, status="NOT_RUN", note=done[tc][2])
                return
            live.set(tc, status="RUNNING", t0=time.time())
            extra = _run_args(plusargs.get(tc))
            res = await anyio.to_thread.run_sync(lambda: run_role(tools, "run", work, {"tc": tc, "top": "tb_top", "workdir": work, "project": project.root,
                                                                               "plusargs": extra},
                                                                  log_name=f"run_{tc}.log", stop=abort if first else halt,
                                                                  extra_args=[] if in_cmd else extra))
        missing: list[str] = []
        log = project.rel(Path(res.log_path)) if res.log_path else ""
        if res.stopped:
            done[tc] = (None, "NOT_RUN", f"stopped after {round(res.duration_s)} s: {why()}", [], None)
            live.set(tc, status="NOT_RUN", note=done[tc][2], log=log, duration_s=round(res.duration_s, 1))
            return
        if res.timed_out:  # (this test's problem with the time limit, not the tool's: the other tests still run)
            status, note = "TIMEOUT", f"killed after {round(res.duration_s)} s (the time limit of the `run` tool, `timeout_s` in config/tools.json)"
        elif bad := broken(res, "run"):
            done[tc] = (res, "", "", [], bad)
            live.set(tc, status="ERROR", note=bad, log=log, duration_s=round(res.duration_s, 1))
            return
        else:
            text = Path(res.log_path).read_text(errors="replace") if res.log_path and Path(res.log_path).is_file() else ""
            status, note = judge(text, res.returncode, ok_codes, tc)
            from q3tui.flows.dv.plain import activity
            from q3tui.flows.dv.plain.plan import file_name

            act = activity.parse(text, tc, lay.tb / "tests" / file_name(c), c.get("failure_modes"))
            if act is not None:
                acts[tc] = act
            covs[tc] = (fcov.parse(text, tc) or {"sim": {}, "bins": {}}) if status == "PASS" else None  # (only a passing test's coverage counts)
            missing = (missing_inputs(text, project.root, seen) or unbuilt.get(tc, [])) if status == "FAIL" else []
            if missing:
                status, note = "BLOCKED", f"missing input(s): {', '.join(missing[:6])}{' …' if len(missing) > 6 else ''}" + (f" (also: {note})" if note else "")
        done[tc] = (res, status, note, missing, None)
        live.set(tc, status=status, note=note, log=log, duration_s=round(res.duration_s, 1),
                 **({"passed": {"rev": rev, "at": artifacts.now(), "fp": fps[tc], "log_digest": log_digest(text)}} if status == "PASS" else {}), kept=False)
        ctx.emit("log", message=f"simulation {tc} {c.get('name', '')}: {status}" + (f" ({note})" if note else "") + f" [{len(done)}/{len(cases)}]")
        if status == "FAIL" and before.get(tc) == "FAIL" and not halt.is_set():
            # stop the others only when it saves real time: the tests left, by their time in the run before, longer than STOP_WORTH_S
            # (rv32iv: 136 of 149 tests left NOT_RUN to save ~2 minutes of 1-second simulations — their results lost, the next round reran
            # them anyway); otherwise they finish and their failures go to the same triage
            left = [t for t in live.by_id.values() if t["tc_id"] not in done and t["tc_id"] not in before]
            known = sorted(t["est_s"] for t in left if t.get("est_s") is not None)
            guess = known[len(known) // 2] if known else UNKNOWN_EST_S
            remaining = sum(t["est_s"] if t.get("est_s") is not None else guess for t in left) / max(1, ctx.cfg.tb.sim_jobs())
            if remaining <= STOP_WORTH_S:
                if left and not again:
                    ctx.emit("log", message=f"simulate: {tc} failed again after its fix; the other {len(left)} test(s) take ~{round(remaining)} s: "
                                            "they finish, their results go to the same triage")
                again.append(tc)
                return
            again.append(tc)
            halt.set()
            rest = len(cases) - len(done) - sum(t not in done for t in before)
            if rest:
                ctx.emit("warning", message=f"simulate: {tc} failed again after its fix: the other {rest} test(s) stop"
                                            + (", the ones that failed before finish" if any(t not in done for t in before) else "") + "; the fix loop goes on")

    async def watch() -> None:  # (cancelled — Ctrl-C, x in the TUI —: the running simulators are killed, not waited for)
        try:
            await anyio.sleep_forever()
        finally:
            halt.set()
            abort.set()

    try:
        async with anyio.create_task_group() as outer:
            outer.start_soon(watch)
            async with anyio.create_task_group() as tg:
                for c in order:
                    tg.start_soon(one, c)
            outer.cancel_scope.cancel()
    finally:
        live.close()
    ran_acts = dict(acts)  # (a kept test's plan was checked when it ran: not handed to tb again)
    # Rebuild derived records from retained logs, including deleted or stale coverage bins.
    from q3tui.flows.dv.plain import activity, plan
    for c in cases:
        tc = c["tc_id"]
        if tc in keep:
            text = (work / f"run_{tc}.log").read_text(errors="replace")
            acts[tc] = activity.parse(text, tc, lay.tb / "tests" / plan.file_name(c), c.get("failure_modes"))
            covs[tc] = fcov.parse(text, tc) or {"sim": {}, "bins": {}}
    write_activity(lay.schemas / ACTIVITY, cases, acts, {t: d[1] for t, d in done.items()})
    cov_now = _record_coverage(ctx, cases, covs)  # (a kept test's coverage is its earlier run's: coverage.store keeps it)
    to_tb = _hand_unchecked(step, ctx, ran_acts, {t: d[1] for t, d in done.items()})  # (passing tests that skipped part of their plan → tb)
    stale = lay.schemas / "dv_evidence.json"  # (a run of this step replaces the record of the last one: kept until now, the TUI shows it meanwhile)
    if stale.is_file():
        stale.unlink()
    for c in cases:  # (in the plan's order, whichever finished first)
        tc = c["tc_id"]
        res, status, note, missing, bad = done[tc]
        if bad:
            raise ToolBroken(bad)
        if res is not None:  # (a run that was stopped, or never started, is no evidence)
            ev.record(project, "run", tc, res, note or f"{c.get('name', '')}", artifacts.now(), status=status)
        elif tc in keep and tc in earlier:  # (its run when it passed: the evidence it still stands on)
            ev.keep(project, earlier[tc], KEPT)
        rows.append((tc, c.get("name", ""), ", ".join(c.get("req_ids") or []), status, note))
        if status == "NOT_RUN":
            not_run.append(tc)
        elif status == "TIMEOUT":
            timed_out.append(tc)
        elif status == "BLOCKED":
            blocked.append((tc, missing))
        elif status != "PASS":
            failed.append((tc, note))
    lay.reports.mkdir(parents=True, exist_ok=True)
    (lay.reports / "dv_test_results.md").write_text(
        "# Test results (released RTL as the DUT)\n\nStatus is read from the simulator log of each run (`schemas/dv_evidence.json`).\n\n| Test | Name | Requirements | Status | Note |\n|---|---|---|---|---|\n"
        + "".join(f"| {a} | `{b}` | {c} | {d} | {e} |\n" for a, b, c, d, e in rows)
        + ("\nTIMEOUT: the run was stopped at the time limit of the `run` tool (`timeout_s` in config/tools.json); it is not judged.\n" if timed_out else "")
        + ("\nBLOCKED: the test could not run for want of input files that are not in the project (programs, images, golden exports); it is neither passed "
           "nor handed back to the testbench.\n" if blocked else "")
        + (f"\nNOT_RUN: stopped, or not started, because {', '.join(again)} failed again after its fix; they run in the next round.\n" if not_run else ""))
    if blocked:
        files = sorted({f for _, m in blocked for f in m})
        ctx.emit("warning", message=f"simulate: {len(blocked)} test(s) blocked, their input files are not in the project "
                                    f"({', '.join(t for t, _ in blocked)}): {', '.join(files[:8])}{' …' if len(files) > 8 else ''}")
    if timed_out:
        ctx.emit("warning", message=f"simulate: {len(timed_out)} test(s) ran past the time limit of the `run` tool and were stopped "
                                    f"({', '.join(timed_out)}): raise `timeout_s` of the role `run` in config/tools.json; they are not judged")
    to_prepare = _hand_blocked(step, ctx, blocked)
    queued = next((int((engine.state.step_meta.get(s.name) or {}).get("queued") or 0) for s in engine.pipeline_steps if s.kind == "dv_tb"), 0)
    shared = shared_failure(failed, sum(1 for r in rows if r[3] in ("PASS", "FAIL")))
    judged = engine.state.step_meta.setdefault(step.name, {}).setdefault("shared_judged", [])
    if shared in judged:  # (once per message: an RTL bug handed over fails the next batches the same way until its flow runs)
        shared = ""
    if failed and queued and shared:
        judged.append(shared)
        ctx.emit("log", message=f"simulate: most tests fail on the same message ({shared[:120]}): a fault of what they share — judged now, "
                                f"before the next batch ({queued} test(s)) is built")
    if failed and queued and not shared:  # (tb has batches to build: they are built and run first, the failures are judged once, after the last
        # batch — not after each one: the same RTL bug judged again every batch costs a triage each time and becomes a "keeps failing" question)
        ctx.emit("warning", message=f"simulate: {len(failed)} test(s) fail ({', '.join(t for t, _ in failed[:8])}{' …' if len(failed) > 8 else ''}): "
                                    f"judged after the last batch — the next one ({queued} test(s)) is built and run first")
        if to_prepare or to_tb:
            engine.state.step_meta[step.name]["loop"] = True
        return
    if failed:
        from q3tui.flows.dv import triage

        original = ("test cases that did not pass (details: reports/dv_test_results.md): " + ", ".join(f"{t} ({n})" for t, n in failed)
                    + ". The expected behavior comes from the approved specification; a failure is a finding about the DUT or the testbench, never a reason to change it")
        by_id = {c["tc_id"]: c for c in cases}
        failures = [{"id": t, "name": by_id[t].get("name", ""), "note": n, "log": project.rel(work / f"run_{t}.log"), "reqs": by_id[t].get("req_ids") or [],
                     "passed": live.by_id[t].get("passed")} for t, n in failed]
        await triage.handle_failures(step, ctx, failures, lay.rtl, "plain", original)  # whose fault: the testbench goes back to tb, the RTL to the rtl flow, the spec to you
        if to_prepare or to_tb:
            engine.state.step_meta[step.name]["loop"] = True
        return
    from q3tui.flows.dv import triage

    triage.reset(engine, step)
    meta = engine.state.step_meta.setdefault(step.name, {})
    # (every test passes and every batch of tb is built: the coverage's holes — a batch still to come may fill them)
    # (a blocked test waits for its input files — a tool you may never have: its group's holes wait with it, the other groups' go on; rv32iv:
    # 16 firmware tests blocked on spike kept the other 17 groups from ever closing)
    group_of = {c.get("tc_id"): c.get("group") or "" for c in (artifacts.read(project, "test_plan.json") or {}).get("test_cases") or []}
    waiting = {group_of.get(t, "") for t, _ in blocked}
    to_plan = _hand_holes(step, ctx, cov_now, waiting) if not (to_prepare or to_tb or queued) else False
    if to_prepare or to_tb or to_plan:
        meta["loop"] = True  # the engine updates prepare / tb / testplan on the change requests, then runs simulate again
    elif not blocked:
        meta.pop("prepare_history", None)
    ctx.emit("log", message=f"simulate: {len(rows) - len(blocked) - len(timed_out)} test case(s) PASS" + (f", {len(blocked)} blocked" if blocked else "")
             + (f", {len(timed_out)} timed out" if timed_out else ""))


# -- functional coverage ----------------------------------------------------------------------------------------------------------------------------

def _record_coverage(ctx, cases: list[dict], covs: dict[str, dict | None]) -> dict | None:
    """Store this run's per-test coverage (with the earlier runs' of the tests that did not run now), count it (`coverage.current`), write
    reports/dv_coverage.md; warn when the bin log and the simulator disagree, or a covergroup never printed (a testbench built before it)."""
    project = ctx.project
    if not fcov.model(project):
        return None
    fcov.store(project, cases, covs)
    cur = fcov.current(project)
    if cur is None:
        return None
    lay_reports = project.reports_dir
    lay_reports.mkdir(parents=True, exist_ok=True)
    (lay_reports / "dv_coverage.md").write_text(fcov.report_md(cur))
    if cur["mismatches"]:
        ctx.emit("warning", message=f"functional coverage: the bin log and the simulator disagree in {len(cur['mismatches'])} test(s) "
                                    f"({cur['mismatches'][0]}) — the model's value sets may not be plain numbers; reports/dv_coverage.md")
    passed = [d for d in covs.values() if d is not None]
    if passed and not any(d["sim"] or d["bins"] for d in passed):
        ctx.emit("warning", message="functional coverage: no passing test printed its coverage (TC_COV): the simv predates the coverage model, "
                                    "or the covergroups are never sampled")
    ctx.emit("log", message=f"functional coverage: {cur['score']}% (goal {cur['goal']}%)" + (
        f"; below the goal: {', '.join(f'{g}' for g in cur['below'][:8])}" if cur["below"] else "") + " — reports/dv_coverage.md")
    return cur


def _hand_holes(step, ctx, cur: dict | None, waiting: set[str] = frozenset()) -> bool:
    """Every test passes and the coverage is below its goal: each group's holes go to `testplan`, scoped to the group (`[testplan:<group>] …`: it
    re-plans only that group); a group never sampled also goes to the testbench's environment (its sample call is never reached). Bounded:
    until the goal is reached or `tb.coverage_rounds` rounds are used (`tb.coverage_stop_flat`: also at a round that raised nothing). `waiting`: groups with a blocked test — theirs wait for it. True when something
    was handed over."""
    from q3tui.steps.common import scoped

    engine = ctx.engine
    if not cur or cur.get("score") is None:
        return False
    meta = engine.state.step_meta.setdefault(step.name, {})
    goal, score = cur["goal"], cur["score"]
    if score >= goal:
        if meta.pop("coverage_rounds", None):
            ctx.emit("log", message=f"functional coverage: {score}% — the goal is reached")
        meta.pop("coverage_stopped", None)
        meta.pop("coverage_handed", None)
        return False
    hist = meta.setdefault("coverage_rounds", [])
    rounds = int(getattr(ctx.cfg.tb, "coverage_rounds", 3))
    flat = bool(hist) and score <= hist[-1] + 0.01
    if len(hist) >= rounds or (flat and ctx.cfg.tb.coverage_stop_flat):
        if meta.get("coverage_stopped") != score:
            meta["coverage_stopped"] = score
            why = f"after {len(hist)} round(s)" if len(hist) >= rounds else "the last round did not raise it"
            ctx.emit("warning", message=f"functional coverage stays at {score}% (goal {goal}%; {why}): holes in {', '.join(cur['below'][:8])} — "
                                        "reports/dv_coverage.md; a change request to testplan (`[testplan:<group>] …`) or leaving bins out "
                                        "(testplan's questions) takes it on")
        return False
    testplan = next((s for s in engine.pipeline_steps if s.kind == "dv_testplan"), None)
    tb = next((s for s in engine.pipeline_steps if s.kind == "dv_tb"), None)
    todo = [g for g in cur["groups"] if g["group"] in cur["below"] and g["group"] not in waiting]
    if testplan is None or not todo:
        if waiting & set(cur["below"]):
            ctx.emit("log", message=f"functional coverage {score}%: the holes of {', '.join(sorted(waiting & set(cur['below'])))} wait for its "
                                    "blocked test(s)")
        return False
    hist.append(score)
    model = {g.name: g for g in fcov.model(ctx.project)}
    # (holes no test can fill because of the literals the testbench samples: a fix of the monitor, asked for once — still there after it, they are
    # holes like the others: the planner says what they are)
    constant = fcov.constant_samples(ctx.project.tb_dir, list(model.values())) if tb is not None else {}
    asked_const = meta.setdefault("coverage_constant", [])
    in_group: dict[str, set[str]] = {}
    for c in (artifacts.read(ctx.project, "test_plan.json") or {}).get("test_cases") or []:
        in_group.setdefault(c.get("group") or "", set()).add(c.get("tc_id"))
    handed = meta.setdefault("coverage_handed", {})  # group → {holes, tests}: the last round's request, to see what the tests it brought did
    planned = 0
    for g in todo:
        m = model.get(g["group"])
        lost = {n: b for n, b in constant.get(g["group"], {}).items() if f"{g['group']}.{n}" not in asked_const}
        if m is not None and lost:
            g, mine = fcov.split_holes(g, lost)
            if mine:
                asked_const += [f"{m.name}.{n}" for n in mine]
                ctx.emit("warning", message=f"functional coverage: the testbench samples literals for {', '.join(f'{m.name}.{n}' for n in mine)} — "
                                            f"{sum(map(len, mine.values()))} hole(s) no test can fill: the monitor is fixed first")
                engine.request_change(tb.name, scoped(tb.name, "top", (
                    f"Functional coverage: the literals in the cov_{m.name}_h.sample(...) calls make bins no test can ever hit (a cross needs one call "
                    "that passes the observed value of each of its points): "
                    + "; ".join(f"{n}: {', '.join(b[:12])}{' …' if len(b) > 12 else ''}" for n, b in mine.items())
                    + f". Definitions: {fcov.definitions_text({'items': [{'name': n, 'holes': b} for n, b in mine.items()]}, m)}. Sample what the "
                    "monitor observed at that event for every point; keep a literal only where the definitions leave no other value.")))
                if not any(i["holes"] for i in g["items"]):
                    continue
        planned += 1
        holes = sorted(f"{i['name']} {b}" for i in g["items"] for b in i["holes"])
        last = handed.get(g["group"]) or {}
        new = sorted(in_group.get(g["group"], set()) - set(last.get("tests") or []))
        still = sorted(set(last.get("holes") or []) & set(holes))
        handed[g["group"]] = {"holes": holes, "tests": sorted(in_group.get(g["group"], set()))}
        missed = (f" {', '.join(new)} — planned for these holes in the last round — pass, yet {', '.join(still[:12])}"
                  f"{' …' if len(still) > 12 else ''} still not hit: what they do is not what is sampled. Judge each against the definitions: "
                  "one they rule out is `coverage_unreachable`; otherwise change the test so the sampled values fall in the bin."
                  if new and still else "")
        defs = fcov.definitions_text(g, m)
        if not g["sampled"] and tb is not None and m is not None:
            engine.request_change(tb.name, scoped(tb.name, "top", f"Functional coverage: the group {g['group']} was never sampled in any passing test — "
                                                 f"cov_{g['group']}_h.sample(...) is never reached; it must run at: {' '.join(m.sample_at.split())} "
                                                 "(from a monitor, whatever test makes that event)."))
        engine.request_change(testplan.name, scoped(testplan.name, g["group"], (
            f"Functional coverage of group {g['group']}: {g['pct']}% (goal {goal}%), sampled at: {' '.join(m.sample_at.split()) if m else '?'}. "
            f"Holes — bins no passing test hit: {fcov.holes_text(g, m)}."
            + (f" The testbench samples each point as defined: {defs}." if defs else "")
            + " Plan test cases that hit them through the DUT's ports (new cases, or more random cases / a wider random constraint in a test of "
            "the group); a bin no test can reach — the spec, or the points' own definitions, rule it out: list it in `coverage_unreachable` with "
            "the reason (never plan around the spec)." + missed)))
    ctx.emit("log", message=f"functional coverage {score}% < {goal}%: the holes of {planned} group(s) go to the test plan "
                            f"(round {len(hist)}/{rounds})" + (f"; {', '.join(sorted(waiting & set(cur['below'])))} wait for blocked test(s)"
                                                               if waiting & set(cur["below"]) else ""))
    return True

