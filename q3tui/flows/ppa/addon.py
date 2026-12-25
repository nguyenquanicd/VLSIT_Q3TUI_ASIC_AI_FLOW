"""Add-on of the PPA flow: the kinds of its settings. Its hand-offs are the task `handoff`, asked for by the steps' questions."""


def register(api) -> None:
    api.setting("ppa_propose", "max_rounds", "PPA rounds", "int", "Kept rounds of change and measurement per baseline (default 3).")
    api.setting("ppa_propose", "max_retries", "Retries after a revert", "int", "New proposals in a row after a reverted round, with what it taught (default 2; 0: stop).")
    api.setting("ppa_verify", "dv", "Function check: dv", "bool", "Run the dv flow's tests on the changed RTL before it is synthesized.")
    api.setting("ppa_verify", "formality", "Function check: Formality", "bool", "Compare the RTL before with the RTL now when only logic changed (tool role asic_lec).")
    for step in ("ppa_target", "ppa_apply", "ppa_verify"):
        api.setting(step, "handoff_flow", "Hand changes to flow", "text", "The flow that owns the RTL and the spec (default rtl).")
