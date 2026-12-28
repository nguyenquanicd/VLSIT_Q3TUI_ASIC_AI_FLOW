"""Debug runs for the dv flow's simulation triage: run one failing test again with a waveform dump of the instances it names, and read the waveform.

The triage reads the spec, the testbench and the RTL; reading alone cannot always tell which side is wrong (rv32iv_sm: an illegal flag "correct on paper" never
reached the core, and the guessed module was handed a fix it could not find). With these tools it shows the fault on a run before it hands a fix over:

- `sim_probe(test, scopes, depth, until_ns, from_ns)`: the tool role `wave` (config/tools.json; the Synopsys preset: VCS UCLI dumps an FSDB when the role's modules bring Verdi,
  else a VPD that `vpd2vcd` makes a VCD of) runs the
  test with the dump; the answer is the test's result lines and the dump's id (D1, D2, …) with its signals.
- `wave_list(dump, pattern)`, `wave_values(dump, signals, start_ns, end_ns)`, `wave_find(dump, signal, value, after_ns)`: read the dump: an FSDB with
  Verdi's own tools (`eda/fsdb.py`), else the VCD by code (`eda/vcd.py`).

Every dump made is recorded (`Probe.runs`): a verdict that hands a fix over cites one as its evidence (`cites`). The files are in build/sim/<tb>/debug/ (disposable).

The build the debug runs use: with a `sim_debug` role (the compile command with the simulator's debug access) they run a second build,
`build/sim/<tb>/dbg/`, compiled the first time a triage makes a dump and again when the sources changed — so the regression's own build (`sim`)
needs no debug access (rv32iv, VCS, the same 341 tests with the same results: 182 CPU minutes on a build with `-debug_access+all`, 81 without; the longest test 43 → 17 minutes).
Without the role the debug runs use the regression's build, as before."""

from __future__ import annotations

import re
from pathlib import Path

ROLE = "wave"
BUILD_ROLE = "sim_debug"  # (optional) the compile command of the build the debug runs use
_STR_LIST = {"type": "array", "items": {"type": "string"}}
_RESULT = re.compile(r"\b(TC_RESULT|TC_DETAIL|UVM_(ERROR|FATAL)|Error-\[|Fatal|\$finish|SMOKE_RESULT)", re.I)


def _text(s: str) -> dict:
    return {"content": [{"type": "text", "text": s}]}


def fill(template: str, variables: dict) -> str:
    """A role's script text with its placeholders filled; braces that are not a known placeholder (Tcl's) stay. A list becomes words."""
    def one(m: re.Match) -> str:
        v = variables.get(m.group(1))
        if v is None:
            return m.group(0)
        return " ".join(map(str, v)) if isinstance(v, (list, tuple)) else str(v)
    return re.sub(r"\{(\w+)\}", one, template)


def _ns(t: float) -> str:
    """A time for the simulator's command line: plain decimal ns (rv32iv: `run 1.54835e+06ns` — Python's :g past 1 ms — was refused by VCS,
    so no window past 1 ms could be dumped and 10 failing tests stayed a question)."""
    return f"{t:.3f}".rstrip("0").rstrip(".") + "ns"


class Probe:
    """The debug runs of one triage: `run` makes a dump, the readers answer from it."""

    def __init__(self, project, tools, work: Path, run_vars, tests: set[str] | None = None):
        self.project, self.tools, self.work = project, tools, work
        self.run_vars = run_vars  # test id → the variables of the `run` role for it ({tc}, {top}, {workdir}, …)
        self.tests = tests  # the tests that may be run (None: any)
        self.dir = work / "debug"
        self.runs: dict[str, dict] = {}  # D1 → {test, scopes, file, log, signals}
        self.dumps: dict[str, object] = {}  # D1 → its reader (vcd.Vcd / fsdb.Fsdb)
        self.build_dir: Path | None = None  # the debug build's folder, once it is known to be up to date

    def _debug_build(self) -> tuple[Path, str | None]:
        """(the folder of the build the debug runs use, why it could not be made). With a `sim_debug` role: `<work>/dbg`, compiled from the
        regression's filelist when it is not the sources the regression's build was compiled from (the stamp); else the regression's build."""
        from q3tui.eda.tools import available, run_role
        from q3tui.flows.dv.plain import gen as tb_gen

        if BUILD_ROLE not in self.tools.roles or not available(self.tools, BUILD_ROLE):
            return self.work, None
        if self.build_dir is not None:
            return self.build_dir, None
        dbg, filelist = self.work / "dbg", self.work / "filelist_tb_abs.f"
        want, cmd = tb_gen.read_stamp(self.work), self.tools.roles[BUILD_ROLE].cmd
        if want is None or tb_gen.read_stamp(dbg) != want or tb_gen.read_stamp_cmd(dbg) != cmd:
            if not filelist.is_file():
                return dbg, f"the regression's filelist ({self.project.rel(filelist)}) is missing: run step simulate first"
            files = [x.strip() for x in filelist.read_text().splitlines() if x.strip() and not x.lstrip().startswith(("+", "-", "//", "#"))]
            dbg.mkdir(parents=True, exist_ok=True)
            try:
                res = run_role(self.tools, BUILD_ROLE, dbg, {**self.run_vars(""), "filelist": filelist, "files": files, "workdir": dbg,
                                                             "incdirs": [x.strip() for x in filelist.read_text().splitlines() if x.strip().startswith("+incdir+")]},
                               log_name="compile.log")
            except Exception as exc:  # noqa: BLE001 - a tool that cannot start: said, not raised
                return dbg, f"the debug build (`{BUILD_ROLE}`) could not start: {exc}"
            if not res.ok or res.errors:
                errs = "; ".join(f"{d.code} {d.message}".strip() for d in res.errors[:5]) or res.summary
                return dbg, f"the debug build (`{BUILD_ROLE}`) failed: {errs} ({self.project.rel(Path(res.log_path)) if res.log_path else 'no log'})"
            if want is not None:
                tb_gen.write_stamp(dbg, want, cmd)
        self.build_dir = dbg
        return dbg, None

    def can_run(self, test: str) -> bool:
        """False for a test whose run needs plusargs the `wave` role cannot pass (no {plusargs}): no debug run can show its failure."""
        role = self.tools.roles[ROLE]
        return not (self.run_vars(test).get("plusargs") and "{plusargs}" not in (role.script or "") + (getattr(role, "cmd", "") or ""))

    def run(self, test: str, scopes: list[str], depth: int = 1, until_ns: float | None = None, from_ns: float | None = None) -> str:
        """`from_ns`: the run goes there without a dump, then dumps up to `until_ns` (the script's `{start}` runs to it; `{until}` is then the
        window's length). rv32iv: a fault in round 97 of a long random test lay past 1 ms; dumping from 0 was too much and it stayed a question."""
        from q3tui.eda import fsdb
        from q3tui.eda.tools import run_role

        test = test.strip()
        if self.tests is not None and test not in self.tests:
            return f"unknown test '{test}': one of {', '.join(sorted(self.tests))}"
        scopes = [s.strip() for s in scopes if s and s.strip()]
        if not scopes:
            return "give the instances to dump (scopes), e.g. tb_top.u_dut.u_core: hierarchical instance paths from the testbench top"
        role = self.tools.roles[ROLE]
        start = max(0.0, float(from_ns or 0))
        if start and "{start}" not in (role.script or "") + (getattr(role, "cmd", "") or ""):
            return ("this project's `wave` role cannot start the dump late (its script has no {start} placeholder): leave from_ns out, or update "
                    "roles.wave of config/tools.json from the preset (q3tui/eda/presets/)")
        if not self.can_run(test):
            return (f"{test}'s run needs plusargs (the test programs' manifest) and this project's `wave` role does not pass them (no {{plusargs}} "
                    "placeholder): add it after +TC={tc} in roles.wave of config/tools.json (the preset has it: q3tui/eda/presets/)")
        if start and until_ns and float(until_ns) <= start:
            return f"until_ns ({until_ns:g}) must be after from_ns ({start:g})"
        build, why = self._debug_build()
        if why:
            return f"{test}: no debug run — {why}"
        did = f"D{len(self.runs) + 1}"
        self.dir.mkdir(parents=True, exist_ok=True)
        for old in self.dir.glob(f"{did}.*"):
            if old.is_file():
                old.unlink()
        files = {"script": self.dir / f"{did}.script", "dump": self.dir / f"{did}.dump", "vcd": self.dir / f"{did}.vcd", "fsdb": self.dir / f"{did}.fsdb"}
        variables = {**self.run_vars(test), "workdir": build, **files, "scopes": scopes, "depth": max(0, int(depth)),
                     "start": f"run {_ns(start)}" if start else "", "until": _ns(float(until_ns) - start) if until_ns else ""}
        if role.script:
            # (the scripts are Tcl: in a list of several, `gen_l[0].u_l` needs braces of its own, or Tcl runs `0` as a command and nothing is dumped)
            words = [f"{{{s}}}" if "[" in s else s for s in scopes] if len(scopes) > 1 else scopes
            files["script"].write_text(fill(role.script, {**variables, "scopes": words}))
        try:
            res = run_role(self.tools, ROLE, self.work, variables, log_name=f"debug/{did}.log")
        except Exception as exc:  # noqa: BLE001 - a command that needs a placeholder this run has not, a tool that cannot start: said, not raised
            return f"{test}: the debug run could not start: {exc}"
        log = Path(res.log_path).read_text(errors="replace") if res.log_path and Path(res.log_path).is_file() else ""
        lines = [x for x in log.splitlines() if _RESULT.search(x)]
        result = "\n".join(lines[:30]) or "\n".join(log.splitlines()[-15:])
        errors = [f"{d.code} {d.message}".strip() for d in res.errors][:10]
        dump, why = self._reader(did, files["vcd"])
        try:
            h = dump.header() if dump is not None else None
        except fsdb.FsdbError as exc:
            h, why = None, str(exc)
        if h is None or not h.vars:
            why = "; ".join([*errors, *([why] if why else [])]) or "no waveform file was written"
            return (f"{test}: the debug run made no waveform ({why}). Check the instance paths (read the RTL for the instance names; from the testbench top, e.g. "
                    f"tb_top.u_dut.<instance>).\nLog (end):\n" + "\n".join(log.splitlines()[-20:]))
        self.dumps[did] = dump
        self.runs[did] = {"test": test, "scopes": scopes, "file": str(dump.path), "log": self.project.rel(Path(res.log_path)) if res.log_path else "", "signals": len(h.vars)}
        names = [v.name for v in h.vars]
        shown = names[:150]
        return (f"{did}: {test} ran with a dump of {', '.join(scopes)} (depth {depth}); {len(names)} signal(s), the run ends at {_ns(h.end_ns())[:-2]} ns."
                + (f"\nTool messages: {'; '.join(errors)}" if errors else "")
                + f"\nResult lines:\n{result or '(none)'}\nSignals{' (first 150: wave_list finds the others)' if len(names) > 150 else ''}:\n" + "\n".join(shown)
                + f"\nRead it with wave_values / wave_find (dump='{did}'); cite '{did}' in the evidence of your verdict.")

    def _reader(self, did: str, vcd_file: Path) -> tuple[object | None, str]:
        """(what reads the dump this run wrote, why nothing can). An FSDB: Verdi's tools, in the `wave` role's environment; else the VCD."""
        from q3tui.eda import fsdb, vcd
        from q3tui.eda.base import ToolEnv

        dumped = next((f for f in sorted(self.dir.glob(f"{did}.*fsdb")) if f.is_file() and f.stat().st_size), None)
        if dumped is not None:
            role = self.tools.roles[ROLE]
            env = ToolEnv(self.tools.env.setup_script, tuple(dict.fromkeys([*self.tools.env.modules, *role.modules])), self.tools.env.modules_init)
            if fsdb.found(env):
                return fsdb.Fsdb(dumped, env, role.env), ""
        if vcd_file.is_file() and vcd_file.stat().st_size:
            return vcd.Vcd(vcd_file), ""
        return None, (f"{dumped.name} was written, but Verdi's {' / '.join(fsdb.TOOLS)} are not found: set up Verdi (`tools.debug.modules` in q3tui.yaml, "
                      f"or the modules of the `{ROLE}` role in config/tools.json)") if dumped is not None else ""

    def _ask(self, dump: str, question) -> str:
        """`question(reader)` for a dump of this triage; a tool that cannot answer is said, not raised."""
        from q3tui.eda.fsdb import FsdbError

        reader = self.dumps.get(dump.strip().upper())
        if reader is None:
            return self._unknown(dump)
        try:
            return question(reader)
        except FsdbError as exc:
            return f"{dump}: {exc}"

    def list(self, dump: str, pattern: str) -> str:
        from q3tui.eda import vcd

        def names(reader) -> str:
            found = vcd.find_vars(reader.header(), pattern or ".")
            return "\n".join(f"{v.name} [{v.width}]" for v in found[:200]) + (f"\n… {len(found) - 200} more" if len(found) > 200 else "") if found else f"no signal matches '{pattern}'"

        return self._ask(dump, names)

    def values(self, dump: str, signals: list[str], start_ns: float = 0.0, end_ns: float | None = None, max_changes: int = 60) -> str:
        from q3tui.eda import vcd

        return self._ask(dump, lambda r: vcd.values(r, [s for s in signals if s.strip()], start_ns, end_ns, max(1, min(int(max_changes), 400))))

    def find(self, dump: str, signal: str, value: str, after_ns: float = 0.0, nth: int = 1) -> str:
        from q3tui.eda import vcd

        return self._ask(dump, lambda r: vcd.find(r, signal, value, after_ns, nth))

    def _unknown(self, dump: str) -> str:
        return f"no dump '{dump}' in this triage" + (f": {', '.join(self.runs)}" if self.runs else ": run sim_probe first")

    def cites(self, evidence: str) -> list[str]:
        """The dumps of this triage the evidence names."""
        return [d for d in dict.fromkeys(re.findall(r"\bD\d+\b", evidence or "", re.I)) if d.upper() in self.runs]

    def sdk_tools(self) -> list:
        import anyio
        from claude_agent_sdk import tool

        @tool("sim_probe", "Run one failing test again with a waveform dump of the instances you name (hierarchical instance paths from the testbench top, "
                           "e.g. tb_top.u_dut.u_core.u_alu; `depth` 1: the signals of those instances, 0: everything below them; `until_ns`: stop the run there; `from_ns`: run to there without a dump and dump only from there — for a failure late in a long test). "
                           "Returns the test's result lines, the dump's id (D1, D2, …) and its signal names.",
              {"type": "object", "properties": {"test": {"type": "string"}, "scopes": _STR_LIST, "depth": {"type": "integer"}, "until_ns": {"type": "number"},
                              "from_ns": {"type": "number"}},
               "required": ["test", "scopes"]})
        async def probe_tool(args: dict) -> dict:
            return _text(await anyio.to_thread.run_sync(lambda: self.run(str(args.get("test", "")), list(args.get("scopes") or []),
                                                                         int(args.get("depth", 1) or 0), args.get("until_ns"),
                                                                         args.get("from_ns"))))

        @tool("wave_list", "The signals of a dump whose name matches `pattern` (a regular expression or a substring), with their widths.",
              {"type": "object", "properties": {"dump": {"type": "string"}, "pattern": {"type": "string"}}, "required": ["dump", "pattern"]})
        async def list_tool(args: dict) -> dict:
            return _text(self.list(str(args.get("dump", "")), str(args.get("pattern", ""))))

        @tool("wave_values", "The values of signals in a dump: each one's value at start_ns, then its changes (time in ns: value) up to end_ns. A signal is its full name "
                             "or the end of it (u_alu.o_result). Vectors in hex.",
              {"type": "object", "properties": {"dump": {"type": "string"}, "signals": _STR_LIST, "start_ns": {"type": "number"}, "end_ns": {"type": "number"},
                                                "max_changes": {"type": "integer"}}, "required": ["dump", "signals"]})
        async def values_tool(args: dict) -> dict:
            return _text(await anyio.to_thread.run_sync(lambda: self.values(str(args.get("dump", "")), list(args.get("signals") or []),
                                                                            float(args.get("start_ns") or 0), args.get("end_ns"), int(args.get("max_changes") or 60))))

        @tool("wave_find", "When a signal of a dump takes a value (1, 0, 0x1f, …): the nth time after after_ns.",
              {"type": "object", "properties": {"dump": {"type": "string"}, "signal": {"type": "string"}, "value": {"type": "string"},
                                                "after_ns": {"type": "number"}, "nth": {"type": "integer"}}, "required": ["dump", "signal", "value"]})
        async def find_tool(args: dict) -> dict:
            return _text(await anyio.to_thread.run_sync(lambda: self.find(str(args.get("dump", "")), str(args.get("signal", "")), str(args.get("value", "")),
                                                                          float(args.get("after_ns") or 0), int(args.get("nth") or 1))))

        return [probe_tool, list_tool, values_tool, find_tool]


def preset_hint(tools, role_name: str = ROLE) -> str:
    """How to add the `wave` role (or `role_name`) when a tools preset has one for the simulator the project's `run` role uses ("" otherwise)."""
    from q3tui.eda.tools import PRESET_DIR, presets
    import json

    parse = getattr(tools.roles.get("run"), "parse", None)
    for name in presets():
        try:
            role = (json.loads((PRESET_DIR / f"{name}.json").read_text()).get("roles") or {}).get(role_name)
        except Exception:  # noqa: BLE001 - a hint only
            continue
        if role and role.get("parse") == parse:
            return f" — the {name} preset has one: `q3tui tools add {role_name}` adds it to config/tools.json (`roles.{role_name}`, with your modules)"
    return ""


_HINTED: set[str] = set()


def build_hint(project, tools) -> str:
    """Once per run of Q3TUI, for a project whose debug runs (`wave`) use the regression's own build: what a `sim_debug` role is for, when a
    preset has one for the project's simulator ("" otherwise). rv32iv's tools.json predated the role: every test ran on the debug build."""
    if ROLE not in tools.roles or BUILD_ROLE in tools.roles or str(project.root) in _HINTED:
        return ""
    how = preset_hint(tools, BUILD_ROLE)
    if not how:
        return ""
    _HINTED.add(str(project.root))
    return ("simulate: the debug runs (the `wave` role) use the build every test runs on, so that build is compiled with the simulator's debug access "
            f"and every test pays for it (rv32iv, VCS: 2.3× the CPU time of a whole regression). A `{BUILD_ROLE}` role gives the debug runs a build of their own, and the "
            f"`sim` role's command can drop the debug option{how}")


# a `wave` role written before FSDB (VCS UCLI → VPD → VCD): what changes in it for a project with Verdi, everything else in it stays
_VPD_CMD, _VPD_SCRIPT = "vpd2vcd {dump} {vcd}", "dump -file {dump} -type VPD"
_FSDB_CMD = "if [ ! -s {fsdb} ]; then vpd2vcd {dump} {vcd}; fi"
_FSDB_SCRIPT = 'if {[auto_execok fsdbreport] eq "" || [catch {dump -file {fsdb} -type FSDB}]} {dump -file {dump} -type VPD}'


def with_verdi(cfg, tools):
    """The tools with a `wave` role that dumps an FSDB, when the user set up Verdi beside VCS; unchanged otherwise (the role makes its VCD).
    Verdi is set up where its tools are found: the role's own environment, else with the modules of `tools.debug` (q3tui.yaml: {adapter: verdi,
    modules}), of `tools.simulator`, or of a role of tools.json that loads Verdi. Only for this run: the project's files are not changed."""
    import dataclasses

    from q3tui.eda import fsdb
    from q3tui.eda.base import ToolEnv

    role = tools.roles.get(ROLE)
    if role is None:
        return tools
    old = "{fsdb}" not in role.cmd + role.script
    if old and not (role.cmd.lstrip().startswith(("sh -c", "bash -c")) and _VPD_CMD in role.cmd and "{script}" in role.cmd and _VPD_SCRIPT in role.script):
        return tools  # (a command of your own, or another simulator's)
    bindings = [b.modules for b in (cfg.tools.debug, cfg.tools.simulator)]
    declared = [[m for m in mods if "verdi" in m.lower()] for mods in (*bindings, *(r.modules for r in tools.roles.values()))]
    for extra in [[], *(m for m in declared if m)]:
        modules = list(dict.fromkeys([*role.modules, *extra]))
        if fsdb.found(ToolEnv(tools.env.setup_script, tuple(dict.fromkeys([*tools.env.modules, *modules])), tools.env.modules_init)):
            break
    else:
        return tools
    new = {"modules": modules}
    if old:
        cmd = role.cmd.replace(_VPD_CMD, _FSDB_CMD, 1).replace(" -ucli", " +fsdb+struct +fsdb+packedmda -ucli", 1)
        new |= {"cmd": cmd if "</dev/null" in cmd else cmd.replace("{script}", "{script} </dev/null", 1), "script": role.script.replace(_VPD_SCRIPT, _FSDB_SCRIPT, 1)}
    return dataclasses.replace(tools, roles={**tools.roles, ROLE: role.model_copy(update=new)})


def for_triage(project, tools, work: Path, kind: str, tests: set[str]) -> Probe | None:
    """The probe of a triage, or None when the `wave` role is not configured / not found (the triage then judges from the files and logs alone).
    Plain testbench only: a UVM test runs with a seed this triage does not have."""
    from q3tui.eda.tools import available

    if kind != "plain" or ROLE not in tools.roles or not available(tools, ROLE):
        return None
    from q3tui.flows.dv.plain import simulate

    tools = with_verdi(project.cfg, tools)
    plusargs = simulate.test_plusargs(project)  # (the test's run with what prepare says it gets: `{plusargs}` in the role's command)
    role = tools.roles[ROLE]
    if plusargs and "{plusargs}" not in (role.script or "") + role.cmd and "+TC={tc}" in role.cmd:
        # (a role written before tests had plusargs: they go right after Q3TUI's own +TC={tc}, as in the preset; the project's file is not changed)
        import dataclasses

        tools = dataclasses.replace(tools, roles={**tools.roles, ROLE: role.model_copy(update={"cmd": role.cmd.replace("+TC={tc}", "+TC={tc} {plusargs}", 1)})})
    return Probe(project, tools, work, lambda tc: {"tc": tc, "top": "tb_top", "workdir": work, "project": project.root,
                                                   "plusargs": simulate._run_args(plusargs.get(tc))}, tests)
