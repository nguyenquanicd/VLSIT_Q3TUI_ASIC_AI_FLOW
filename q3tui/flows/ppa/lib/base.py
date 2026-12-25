"""Shared pieces of the PPA flow's steps: its files, the design as it stands (the last kept measurement), the other flows' state."""
from __future__ import annotations

import difflib
from pathlib import Path

from q3tui.core.project import read_json, sha256_json
from q3tui.flows.asic.lib.base import SYNTH_JSON, AsicStep
from q3tui.flows.fpga.lib import hints
from q3tui.flows.fpga.lib import sdc as sdcmod
from q3tui.steps.common import StepQuestions, StepTasks

TARGET_JSON = "ppa_target.json"  # schemas/: the mode and the targets (ppa_target)
ORIGINAL_JSON = "ppa_original.json"  # schemas/: the measurement of the RTL the flow started from; a new baseline does not replace it
BASELINE_JSON = "ppa_baseline.json"  # schemas/: the first measurement (ppa_baseline)
PLAN_JSON = "ppa_proposals.json"  # schemas/: this round's findings, proposals, your choice (ppa_propose)
APPLY_JSON = "ppa_apply.json"  # schemas/: what was handed off, and the copy to go back to (ppa_apply)
RESULT_JSON = "ppa_result.json"  # schemas/: this round's checks, measurement and verdict (ppa_verify)
ROUNDS_JSON = "ppa_rounds.json"  # schemas/: every finished round (ppa_verify)
TASKS_JSON = "ppa_tasks.json"  # schemas/: what each task did in the last run of its step
KEEP, REVERT = "kept", "reverted"


class PpaStep(StepTasks, StepQuestions, AsicStep):
    tasks_json = TASKS_JSON

    def summary_md(self, engine) -> Path:
        return engine.project.reports_dir / "ppa_summary.md"

    def round_dir(self, engine, n: int) -> Path:
        """The copy of what a round may change, made before it (outside build/, so a clean build does not lose it)."""
        return engine.project.state_dir / "ppa" / f"round_{n}"

    def answers_file(self, engine) -> Path:
        return self._q_paths(engine)[1]

    def reset_files(self, engine) -> list[Path]:
        return [*self.outputs(engine), *self._q_paths(engine), self.artifact(engine, f"questions/{self.name}.asks.json")]

    def default_to_apply(self, q: dict) -> str | None:
        return q.get("default_assumption") or None  # (an accepted default is a decision this step has not acted on yet)

    def target(self, engine) -> dict:
        return self.read(engine, TARGET_JSON, {}) or {}

    def rounds(self, engine) -> list[dict]:
        """The finished rounds since the current baseline (a new baseline starts a new count; the earlier ones stay in the file)."""
        return rounds_of(self.read(engine, ROUNDS_JSON, {}) or {}, self.read(engine, BASELINE_JSON, {}) or {})

    def current(self, engine) -> dict:
        return current(self.read(engine, BASELINE_JSON, {}) or {}, self.rounds(engine))

    def rtl_sha(self, engine) -> str:
        return hints.rtl_sha(engine.project)

    def all_rounds(self, engine) -> list[dict]:
        return (self.read(engine, ROUNDS_JSON, {}) or {}).get("rounds", [])

    def spent(self, engine) -> str:
        """Why no further round may start, or "": `max_rounds` counts the rounds you kept, `max_retries` the new tries after a reverted one."""
        opts = (engine.by_name.get("ppa_propose") or self).options
        most, tries, rounds = int(opts.get("max_rounds") or 3), int(opts.get("max_retries", 2)), self.rounds(engine)
        kept = sum(r["decision"] == KEEP for r in rounds)
        failed = next((i for i, r in enumerate(reversed(rounds)) if r["decision"] == KEEP), len(rounds))
        if kept >= most:
            return f"{kept} round(s) kept (option max_rounds); raise it in Settings to go on"
        if failed > tries:
            return f"{failed} round(s) in a row reverted (option max_retries: {tries}); the design is the last one that kept its function. Last reason: {rounds[-1]['why']}"
        return ""

    def ready(self, engine, name: str, *status: str) -> bool:
        return (self.read(engine, name, {}) or {}).get("status") in status

    # -- the other flows --------------------------------------------------------------------------------------------------------------
    def other(self, ctx_or_engine, flow: str):
        """An engine of another flow on this project."""
        from q3tui import flows
        from q3tui.pipeline.engine import Engine

        eng = getattr(ctx_or_engine, "engine", ctx_or_engine)
        return Engine(eng.project, eng.bus, flow=flows.load_flow(flow, eng.project.root))

    def synth(self, engine) -> dict:
        return read_json(self.artifact(engine, SYNTH_JSON), {}) or {}

    def synth_current(self, engine) -> bool:
        """The last synthesis passed as a run and read the RTL as it is now (cheap: no engine of the asic flow)."""
        s = self.synth(engine)
        return s.get("status") == "pass" and s.get("rtl_sha") == self.rtl_sha(engine)

    def sdc_edit(self, engine, lines: list[str]) -> list[str]:
        """Add plain SDC commands to the SDC the FPGA and ASIC flows share (constraints/sdc/sdc.json: extra_tcl); returns the ones added."""
        cfg = sdcmod.load(engine.project)
        if cfg is None:
            raise ValueError("constraints/sdc/sdc.json does not exist: a hand-written SDC is yours to change")
        added = sdcmod.add_extra(cfg, lines)
        ports = sdcmod.top_ports(engine.project, self.filelist(engine), self.top(engine))
        sdcmod.render(cfg, ports)  # (validate before anything is written)
        sdcmod.save(engine.project, cfg)
        sdcmod.write(engine.project, cfg, ports)
        return added


def rounds_of(rounds: dict, baseline: dict) -> list[dict]:
    return [r for r in rounds.get("rounds", []) if r.get("baseline") == baseline.get("id")]


def rtl_diff(old: Path, new: Path, limit: int = 400) -> str:
    """The RTL before a round against the RTL after it."""
    files = sorted({f.relative_to(d) for d in (old, new) for f in d.rglob("*") if f.suffix in (".sv", ".v", ".svh", ".vh")})
    read = lambda f: f.read_text(errors="replace").splitlines() if f.is_file() else []  # noqa: E731
    lines = [x for f in files for x in difflib.unified_diff(read(old / f), read(new / f), f"before/{f}", f"after/{f}", lineterm="", n=2)]
    return "\n".join(lines[:limit] + ([f"… {len(lines) - limit} more lines"] if len(lines) > limit else []))


def current(baseline: dict, rounds: list[dict]) -> dict:
    """The design as it stands: the last kept round's measurement, else the baseline's."""
    kept = [r["after"] for r in rounds if r.get("decision") == KEEP and r.get("after")]
    return kept[-1] if kept else baseline.get("measure") or {}


def baseline_id(measure: dict) -> str:
    return sha256_json(measure)[:12]
