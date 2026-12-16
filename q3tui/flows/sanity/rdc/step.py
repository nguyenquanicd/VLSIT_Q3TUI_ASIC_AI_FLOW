"""Sanity step `rdc`: the RDC lane (VC Static `check_rdc`), as the flow's shared tasks (lib/lane.py, TASKS.md)."""

from pathlib import Path

from q3tui.flows import skill_sections
from q3tui.flows.sanity.lib.lane import LaneStep
from q3tui.flows.sanity.tasks.add_waiver import task as add_waiver
from q3tui.flows.sanity.tasks.env_setup import task as env_setup
from q3tui.flows.sanity.tasks.handoff import task as handoff
from q3tui.flows.sanity.tasks.run_sanity import task as run_sanity
from q3tui.flows.sanity.tasks.summary import task as summary

HERE = Path(__file__).parent


class Step(LaneStep):
    name = "rdc"
    title = "RDC"
    deps = ("sdc",)
    role = "rdc"
    tool_role = "rdc"
    tool_roles = ("rdc",)
    skill_path = HERE
    system = skill_sections(HERE / "md" / "skill.md")["SYSTEM"]
    tasks = (env_setup.TASK, run_sanity.TASK, add_waiver.TASK, handoff.TASK, summary.TASK)
