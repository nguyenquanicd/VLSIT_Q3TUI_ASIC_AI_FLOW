"""Sanity step `gca`: the constraints themselves (Synopsys Galaxy Constraint Analyzer: `pt_shell -constraints`), as the flow's shared tasks
(lib/lane.py, TASKS.md).

GCA reads a mapped netlist, not RTL: the lane takes the ASIC flow's netlist of the RTL as it is now, with its libraries, and the shared SDC. An SDC
edit does not need a new netlist, an RTL edit does. Without a netlist the lane asks you whether to run the asic flow here; until then, or without
the tool, it is NOT RUN: said so everywhere, never counted as clean, and the other lanes go on.

Errors stay open until they are fixed or waived; warnings are reviewed too but do not hold the lane open (`blocks`)."""

from pathlib import Path

from q3tui.core.project import read_json, sha256_file, sha256_json
from q3tui.eda import tools as toolmod
from q3tui.flows import skill_sections
from q3tui.flows.fpga.lib import hints
from q3tui.flows.sanity.lib import script
from q3tui.flows.sanity.lib.lane import LaneStep
from q3tui.flows.sanity.tasks.add_waiver import task as add_waiver
from q3tui.flows.sanity.tasks.env_setup import task as env_setup
from q3tui.flows.sanity.tasks.handoff import task as handoff
from q3tui.flows.sanity.tasks.run_sanity import task as run_sanity
from q3tui.flows.sanity.tasks.summary import task as summary
from q3tui.pipeline.base import StepFailed

HERE = Path(__file__).parent
SYNTH_JSON = "asic_synth.json"
RUN, LATER = "Run the asic flow here", "Not now"
HAND_OFF, KEEP = "Hand off the warnings", "Keep the result as it is"


class Step(LaneStep):
    name = "gca"
    title = "GCA"
    deps = ("sdc",)
    role = "gca"
    tool_role = "gca"
    tool_roles = ("gca",)
    uses_setup = False
    skill_path = HERE
    system = skill_sections(HERE / "md" / "skill.md")["SYSTEM"]
    tasks = (env_setup.TASK, run_sanity.TASK, add_waiver.TASK, handoff.TASK, summary.TASK)
    tool_fix_options = {"extra_tcl": "Tcl lines added after the SDC, before analyze_design (set_case_analysis, disable_rule, …)"}

    def tools(self, engine):
        """A project set up before this lane has no `gca` role: its PrimeTime role is the same install (env, modules)."""
        tools = super().tools(engine)
        for name in ("sta", "eco_sta"):
            role = tools.roles.get(name)
            if "gca" not in tools.roles and role is not None and "pt_shell " in role.cmd:
                tools.roles["gca"] = role.model_copy(update={"cmd": "pt_shell -constraints -f {script}", "parse": {"error": ["^Error:", "^Warning: No .* objects matched"], "warning": []}})
        return tools

    def synth(self, engine) -> dict:
        return read_json(self.artifact(engine, SYNTH_JSON), {}) or {}

    def netlist(self, engine) -> Path | None:
        """The asic flow's netlist, when it was made from the RTL as it is now."""
        s = self.synth(engine)
        f = engine.project.root / s["netlist"] if s.get("netlist") else None
        return f if f and f.is_file() and s.get("status") == "pass" and s.get("rtl_sha") == hints.rtl_sha(engine.project) else None

    def inputs(self, engine) -> list[Path]:
        return [*super().inputs(engine), *engine.project.spec_documents(), *(f for f in (self.artifact(engine, SYNTH_JSON), self.netlist(engine)) if f and f.is_file())]

    def blocks(self, violation: dict) -> bool:
        return violation.get("severity") in ("fatal", "error")

    # -- the netlist: there, or asked for -------------------------------------------------------------------------------------------------------

    def _netlist_question(self, engine) -> str:
        return "GCA-NETLIST-" + hints.rtl_sha(engine.project)[:6]  # (asked again when the RTL changed)

    def _asking(self, engine) -> list[dict]:
        ask = super()._asking(engine)
        if self.report(engine).get("needs") == "netlist" and self.netlist(engine) is None:
            qid = self._netlist_question(engine)
            ask.append({"id": "netlist", "sig": qid, "action": "netlist", "answer": self.answers(engine).get(qid, ""), "options": [RUN, LATER],
                        "question": "GCA checks the SDC on a netlist, and there is none of this RTL. Run the asic flow (up to asic_synth) in this step?",
                        "reason": f"{LATER}: GCA stays NOT RUN (never counted as clean); the other lanes are not affected."})
        if fixes := self._warning_fixes(engine):
            ids = {i["id"] for i in fixes}
            ask = [i for i in ask if i["id"] not in ids]  # (an SDC request asks by itself: one question for all of them)
            qid = self._warning_question(fixes)
            what = "; ".join(f"{i['id']} ({len(i.get('members') or [1])}) → {i['action']}: "
                             f"{' '.join((i.get('change') or i.get('sdc_request') or i['reason']).split())[:200]}" for i in fixes)
            ask.append({"id": "warnings", "sig": qid, "action": "warnings", "answer": self.answers(engine).get(qid, ""), "options": [HAND_OFF, KEEP],
                        "question": f"GCA has warnings the review would fix ({len(fixes)} request(s)). Hand them off, or keep the result as it is?",
                        "reason": f"{what}. Warnings do not hold the lane open: {KEEP.lower()} changes nothing."})
        return ask

    # -- the warnings: fixed only when you say so -------------------------------------------------------------------------------------------------

    def _warning_fixes(self, engine) -> list[dict]:
        """The fixes proposed for warnings, not handed off yet (an RTL bug is open like an error: it needs no question)."""
        quiet = {v["id"] for v in self.report(engine).get("violations", []) if not self.blocks(v)}
        return [i for i in handoff.pending(self, engine, held=True) if i["id"] in quiet and i["action"] != "fix_rtl"]

    @staticmethod
    def _warning_question(fixes: list[dict]) -> str:
        return "GCA-WARN-" + sha256_json(sorted([i["sig"], i["action"], i.get("change") or i.get("sdc_request") or ""] for i in fixes))[:6]  # (other fixes: asked again)

    def held(self, engine) -> set[str]:
        return {i["id"] for i in self._warning_fixes(engine)}

    def answer(self, engine, question_id: str, text: str) -> bool:
        ids = ",".join(f"gca:{i['id']}" for i in self._warning_fixes(engine))
        if not super().answer(engine, question_id, text):
            return False
        if question_id.startswith("GCA-WARN-") and text.strip().lower().startswith("hand"):
            from q3tui.core.ops import Ops

            Ops(engine).run_action("sanity_handoff", ids=ids)  # (your answer is the approval: sent at once)
        return True

    def other(self, ctx, flow: str):
        from q3tui import flows
        from q3tui.pipeline.engine import Engine

        return Engine(ctx.project, ctx.engine.bus, flow=flows.load_flow(flow, ctx.project.root))

    async def not_ready(self, ctx) -> dict | None:
        engine = ctx.engine
        try:
            run_sanity._tools(self, engine)
        except StepFailed as exc:
            return {"why": f"no GCA (PrimeTime's pt_shell): set the `gca` role in config/tools.json, cmd and modules ({str(exc)[:80]}…)"}
        if self.netlist(engine) is None and self.answers(engine).get(self._netlist_question(engine), "").lower().startswith("run"):
            from q3tui.flows.ppa.tasks.handoff.task import run_flow, stopped

            outcome = await run_flow(self, ctx, "asic", stop="asic_synth")
            if self.netlist(engine) is None:
                raise stopped("asic", outcome)
        if self.netlist(engine) is None:
            return {"needs": "netlist", "why": "no netlist of this RTL: run the asic flow (up to asic_synth), or answer the question to run it here"}
        return None

    # -- the script -----------------------------------------------------------------------------------------------------------------------------

    def script_text(self, engine, top: str, work: Path, waive: Path | None = None) -> str:
        s, net = self.synth(engine), self.netlist(engine)
        libs = [str(engine.project.root / x) for x in (*(s.get("library") or []), *(s.get("macro_libraries") or []))]
        return script.gca_text(s.get("top") or top, net, sha256_file(net), libs, self.sdc_top(engine), work, str(self.options.get("extra_tcl") or ""), waive)

    def applied(self, engine) -> str:
        return str(self.options.get("extra_tcl") or "")
