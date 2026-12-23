"""Sanity step `lint`: the lint lane (VC Static `check_lint`, tool role `vc_lint`), as the flow's shared tasks (lib/lane.py, TASKS.md).
Its environment is its script alone: no SDC, no AI-decided setup; `options.goal` is the rule set, `options.blackbox` the modules left out."""

from pathlib import Path

from q3tui.flows import skill_sections
from q3tui.flows.sanity.lib import script
from q3tui.flows.sanity.lib.lane import LaneStep
from q3tui.flows.sanity.tasks.add_waiver import task as add_waiver
from q3tui.flows.sanity.tasks.env_setup import task as env_setup
from q3tui.flows.sanity.tasks.handoff import task as handoff
from q3tui.flows.sanity.tasks.run_sanity import task as run_sanity
from q3tui.flows.sanity.tasks.summary import task as summary

HERE = Path(__file__).parent


class Step(LaneStep):
    name = "lint"
    title = "LINT"
    deps = ()
    role = "lint"
    tool_role = "vc_lint"  # (the rtl flow's `lint` role is another tool: Verible / Verilator)
    tool_roles = ("vc_lint",)
    uses_sdc = False
    uses_setup = False
    skill_path = HERE
    system = skill_sections(HERE / "md" / "skill.md")["SYSTEM"]
    tasks = (env_setup.TASK, run_sanity.TASK, add_waiver.TASK, handoff.TASK, summary.TASK)

    def tools(self, engine):
        """A project set up before this lane has no `vc_lint` role: its `cdc` role is the same VC Static install (cmd, env, modules)."""
        tools = super().tools(engine)
        if "vc_lint" not in tools.roles and "cdc" in tools.roles:
            tools.roles["vc_lint"] = tools.roles["cdc"]
        return tools

    def script_text(self, engine, top: str, work: Path, waive: Path | None = None) -> str:
        opts = self.options
        return script.lint_text(top, script.absolute_filelist(self.filelist(engine), engine.project.root, work), work, str(opts.get("goal") or "lint_rtl"),
                                str(opts.get("extra_tcl") or ""), waive, opts.get("blackbox"))
