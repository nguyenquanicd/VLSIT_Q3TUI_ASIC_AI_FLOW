"""Reading an FSDB waveform with Verdi's own command-line tools (`fsdbdebug`: the signals and the time range; `fsdbreport`: values in a window).

FSDB is a closed format: nothing here parses the file, and no VCD is made from it. An `Fsdb` offers what `eda/vcd.py` reads a dump by (`header`,
`changes`), so `vcd.values` / `vcd.find` answer the same for both. The tools run in the environment of the tool role that made the dump (its modules
must bring Verdi). Seen with Verdi X-2025.06: `fsdbreport` keeps only the last of several `-s` options (all signals go after one), stops when one
signal is unknown, and exits 0 either way."""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
from pathlib import Path

from q3tui.eda.base import ToolEnv
from q3tui.eda.vcd import Header, Var, _timescale

TOOLS = ("fsdbdebug", "fsdbreport")
TIMEOUT_S = 600
_VAR = re.compile(r"^\s*Var:\s+(\S+)\s+(.+?)\s+l:(-?\d+)\s+r:(-?\d+)\s")
_SCOPE = re.compile(r"^\s*Scope:\s+\S+\s+(\\\S+|\S+)")
_HEADERS: dict[tuple[str, float], Header] = {}


class FsdbError(RuntimeError):
    pass


def found(env: ToolEnv) -> bool:
    """Verdi's tools can be run in this environment."""
    try:
        return all(env.which(t) for t in TOOLS)
    except Exception:  # noqa: BLE001 - an environment that cannot be loaded has no tools
        return False


class Fsdb:
    def __init__(self, path: Path, env: ToolEnv, variables: dict[str, str] | None = None):
        self.path, self.env, self.variables = Path(path).resolve(), env, dict(variables or {})

    def _run(self, argv: list[str], cwd: str) -> str:
        """The tool's output (it writes a log folder where it runs: a temporary one)."""
        try:
            p = subprocess.run(self.env.wrap(argv), cwd=cwd, env={**os.environ, **self.variables}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, timeout=TIMEOUT_S, text=True, errors="replace")
        except subprocess.TimeoutExpired as exc:
            raise FsdbError(f"{argv[0]} did not finish in {TIMEOUT_S} s: narrow the window") from exc
        except OSError as exc:
            raise FsdbError(f"{argv[0]} could not start: {exc}") from exc
        if p.returncode != 0:
            raise FsdbError(f"{argv[0]} failed (rc={p.returncode}): " + " ".join(p.stdout.split()[-40:]))
        return p.stdout

    def header(self) -> Header:
        key = (str(self.path), self.path.stat().st_mtime)
        if key not in _HEADERS:
            with tempfile.TemporaryDirectory(prefix="q3tui_fsdb_") as d:
                _HEADERS[key] = parse_header(self._run(["fsdbdebug", "-info", str(self.path)], d), self._run(["fsdbdebug", "-hier_tree", str(self.path)], d))
        return _HEADERS[key]

    def changes(self, codes: set[str], t0: int = 0, t1: int | None = None):
        """(tick, code, value) in time order: every signal's value at `t0` (or where the dump starts, when later), then its changes up to `t1`."""
        h = self.header()
        first, last = max(t0, h.start_tick), h.end_tick if t1 is None else min(t1, h.end_tick)
        first = min(first, h.end_tick)  # (past the end: the last values, as they stay)
        if last < h.start_tick or not codes:
            return
        ps = h.ns_per_tick * 1000  # (whole numbers of a unit the tool takes: its default, ns, would cut a ps tick)
        at = (lambda t: f"{round(t * ps)}ps") if ps >= 1 else (lambda t: f"{round(t * ps * 1000)}fs")
        kinds = {v.code: v.kind for v in h.vars}
        order = sorted(codes)
        with tempfile.TemporaryDirectory(prefix="q3tui_fsdb_") as d:
            out = Path(d) / "report.csv"
            said = self._run(["fsdbreport", str(self.path), "-nolog", "-csv", "-of", "b", "-bt", at(first), "-et", at(max(first, last)), "-o", str(out), "-s", *order], d)
            if not out.is_file() or not out.stat().st_size:
                raise FsdbError("fsdbreport wrote no values: " + ("; ".join(x.strip() for x in said.splitlines() if "*WARN*" in x or "*ERR" in x.upper()) or "no reason given"))
            with out.open(errors="replace") as f:
                head = f.readline().rstrip("\n").split(",")
                unit = re.match(r"Time\((\d+\s*[munpf]?s)\)", head[0])
                scale = _timescale(unit.group(1)) / h.ns_per_tick if unit else 1.0
                names = {c.strip(): c for c in order}
                cols = [names.get(c.strip()) for c in head[1:]]
                if missing := set(order) - set(cols):
                    raise FsdbError(f"fsdbreport left out {', '.join(sorted(missing))}")
                before: dict[str, str] = {}
                for line in f:
                    row = line.rstrip("\n").split(",")
                    if len(row) != len(cols) + 1 or not row[0].strip().isdigit():
                        continue
                    tick = round(int(row[0]) * scale)
                    for code, value in zip(cols, row[1:]):
                        if code is not None and before.get(code) != value:
                            before[code] = value
                            yield tick, code, (_real(value.strip()) if kinds.get(code) == "real" else value.strip().lower())


_SI = {"T": 1e12, "G": 1e9, "M": 1e6, "K": 1e3, "k": 1e3, "m": 1e-3, "u": 1e-6, "n": 1e-9, "p": 1e-12, "f": 1e-15}


def _real(value: str) -> str:
    """A real as a VCD writes it: fsdbreport says 500.0m for 0.5."""
    try:
        return f"r{float(value[:-1]) * _SI[value[-1]] if value[-1:] in _SI else float(value):g}"
    except ValueError:
        return "r" + value


def parse_header(info: str, tree: str) -> Header:
    """`fsdbdebug -info` (time unit and range) and `-hier_tree` (scopes and signals) → the dump's header."""
    h = Header()
    if m := re.search(r"scale unit\s*:\s*(\d+\s*[munpf]?s)", info):
        h.ns_per_tick = _timescale(m.group(1))
    ends = {k: int(m.group(1)) for k in ("minimum", "maximum") if (m := re.search(rf"{k} xtag\s*:\s*\(\d+ (\d+)\)", info))}
    h.start_tick, h.end_tick = ends.get("minimum", 0), ends.get("maximum", 0)
    scope: list[str] = []
    seen: set[str] = set()
    for line in tree.splitlines():
        if m := _SCOPE.match(line):
            scope.append(m.group(1))
        elif line.lstrip().startswith("Upscope:"):
            scope.pop() if scope else None
        elif m := _VAR.match(line):
            kind, full, left, right = m.group(1).removeprefix("vcd_"), m.group(2), int(m.group(3)), int(m.group(4))
            prefix = ".".join(scope) + "."
            leaf = full[len(prefix):] if scope and full.startswith(prefix) else full
            code = "/" + "/".join([*scope, leaf]) + (" " if leaf.startswith("\\") else "")  # (an escaped identifier ends with a space)
            if code in seen:
                continue
            seen.add(code)
            name = (prefix + leaf.removeprefix("\\") if leaf is not full else full).removesuffix(f"[{left}:{right}]")  # (`\\a.b`: a.b, as in a VCD)
            h.vars.append(Var(code, name, 1 if kind == "real" else abs(left - right) + 1, kind))
    return h
