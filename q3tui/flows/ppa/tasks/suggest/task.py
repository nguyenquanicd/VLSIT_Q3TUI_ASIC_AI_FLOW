"""Task `suggest`: what to change, from the findings, the knowledge (knowledge/index.md, methods/<id>.md) and what the earlier rounds taught.
Code checks every proposal (method, owner, module, SDC, compile option, not one that was reverted before); the LLM gets the problems once,
then what still fails is dropped."""
from __future__ import annotations

from pathlib import Path

from q3tui.flows.fpga.lib import sdc as sdcmod
from q3tui.flows.ppa.lib import knowledge, metrics
from q3tui.flows.ppa.lib.base import REVERT
from q3tui.flows.ppa.lib.models import Proposal, Suggestions
from q3tui.llm.runtime import Stage

TASK = ("suggest", "AI: proposals from the knowledge, each with a predicted PPA range, its risk and who makes it (code checks them; a reverted one comes back once at most, with what is different)")
PROMPT = (Path(__file__).parent / "prompt.md").read_text().strip()
SPEC_CLASSES = ("interface", "library")


def classes(p: Proposal) -> list[str]:
    """The classes of its methods; a change that touches a register is `state` whatever its method is (Formality matches registers one to one)."""
    return sorted({knowledge.methods()[m]["class"] for m in p.methods} | ({"state"} if p.target == "rtl" and p.changes_registers else set()))


def problems(p: Proposal, modules: list[str], rounds: list[dict]) -> list[str]:
    known, out = knowledge.methods(), []
    if not p.methods or (bad := [m for m in p.methods if m not in known]):
        return [f"unknown method {', '.join(bad) if p.methods else '(none)'}: use the ids of the index"]
    classes = {known[m]["class"] for m in p.methods}
    if p.target == "rtl":
        if p.module not in modules:
            out.append(f"module '{p.module}' is not in src/rtl/")
        if spec := classes & set(SPEC_CLASSES) - ({"library"} if p.methods == ["block-sleep"] else set()):
            out.append(f"class {', '.join(sorted(spec))} changes what the design promises: target spec")
    if p.target == "sdc" and sdcmod.extra_lines(p.sdc_lines) is None:
        out.append("sdc_lines are not plain SDC commands")
    if p.target == "tool" and not p.tool_flag:
        out.append("tool_flag is missing")
    if any(e.low_pct > e.high_pct or e.low_pct <= -100 for e in p.effects):
        out.append("an effect's range is not valid")
    again = [str(r["round"]) for r in rounds if r.get("decision") == REVERT
             and any(set(q["methods"]) == set(p.methods) and (q["target"], q["module"]) == (p.target, p.module) for q in r["applied"])]
    if len(again) > 1:  # (one second try, with a reason)
        out.append(f"the same method on the same module was reverted in rounds {', '.join(again)}: not a third time")
    elif again and not p.differs.strip():
        out.append(f"the same method on the same module was reverted in round {again[0]}: drop it, or say in `differs` what failed then and what is different now")
    return out


def failures(r: dict) -> list[str]:
    """What exactly went wrong in a round, from its checks: the experience a new try has to use."""
    checks, out = r.get("checks") or {}, []
    for k, name in (("formality", "Formality (RTL before / after)"), ("netlist", "Formality (netlist / RTL)")):
        c = checks.get(k) or {}
        if c.get("status") == "not_equivalent":
            out.append(f"{name}: {c.get('failing') or 'some'} point(s) differ" + (f": {', '.join(c['points'])}" if c.get("points") else "") + (f" ({c['note']})" if c.get("note") else ""))
    if (dv := checks.get("dv") or {}).get("failing"):
        out.append(f"dv: tests that passed before fail now: {', '.join(dv['failing'][:20])}")
    if r.get("requirements"):
        out.append(f"The change made the owner flow change requirements ({', '.join(r['requirements'])}): the next proposal must not need that")
    return out


def history(rounds: list[dict]) -> str:
    """What the earlier rounds did, predicted and measured — the experience the next proposals start from."""
    lines = []
    for r in rounds:
        lines.append(f"### Round {r['round']}: {r['result']}, {r['decision']} — {r['why']}")
        lines += [f"- {p['id']} {p['title']} ({', '.join(p['methods'])}; {p['target']} {p['module']}): {p['change']}" for p in r["applied"]]
        for k in metrics.MAIN:
            lo, hi = (r.get("predicted") or {}).get(k) or (None, None)
            lines.append(f"- {metrics.METRICS[k][0]}: before {metrics.show(k, r['before'].get(k))}, predicted {metrics.show(k, lo)} to {metrics.show(k, hi)}, "
                         f"measured {metrics.show(k, (r.get('after') or {}).get(k))}")
        lines += [f"- {x}" for x in failures(r)]
        if r.get("words"):
            lines.append(f"- The designer said: {r['words']}")
        lines += [f"- Lesson: {x}" for x in r.get("lessons") or []]
    return "\n".join(lines)


async def run(step, ctx, facts: str, analysis: dict, rounds: list[dict], wishes: list[str]) -> dict:
    engine, project = ctx.engine, ctx.project
    modules = [f.stem for f in step.rtl_files(engine)]
    found = "\n".join(f"- [{f['metric']}] {f['file']}:{f['line']} ({f['module']}): {f['issue']} Evidence: {f['evidence']}" for f in analysis["findings"])
    prompt = "\n\n".join(x for x in (
        f"# Knowledge index (method files: {knowledge.FOLDER / 'methods'}/<id>.md)\n\n{knowledge.INDEX.read_text()}", facts,
        f"## Analysis\n{analysis['summary']}\n\n## Findings\n{found or '- none'}", f"## Modules\n{', '.join(modules)}",
        f"## Earlier rounds\n{history(rounds)}" if rounds else "", "## The designer asks\n" + "\n".join(f"- {w}" for w in wishes) if wishes else "") if x)
    stage = lambda text: Stage(name="ppa_suggest", system_prompt=PROMPT, prompt=text, cwd=project.root, add_dirs=[knowledge.FOLDER],  # noqa: E731
                               builtin_tools=["Read", "Grep", "Glob"], output_model=Suggestions, deny_dirs=[project.tb_dir])
    out: Suggestions = (await ctx.llm(stage(prompt))).output
    bad = {i: x for i, p in enumerate(out.proposals, 1) if (x := problems(p, modules, rounds))}
    if bad:
        say = "\n".join(f"- proposal {i} ({out.proposals[i - 1].title}): {'; '.join(x)}" for i, x in bad.items())
        out = (await ctx.llm(stage(f"{prompt}\n\n## Your last answer\n{out.model_dump_json()}\n\n## Problems to fix (return the whole answer again)\n{say}"))).output
        bad = {i: x for i, p in enumerate(out.proposals, 1) if (x := problems(p, modules, rounds))}
        for i, x in bad.items():
            ctx.emit("warning", message=f"PPA: proposal '{out.proposals[i - 1].title}' dropped: {'; '.join(x)}")
    kept = [(i, p) for i, p in enumerate(out.proposals, 1) if i not in bad][:5]
    proposals = [{"id": f"P{n}", **p.model_dump(), "class": classes(p)} for n, (_, p) in enumerate(kept, 1)]
    rec = [f"P{n}" for n, (i, _) in enumerate(kept, 1) if i in out.recommended] or [p["id"] for p in proposals[:1]]
    if not proposals and bad:  # (say it was the check, not the AI, that left nothing)
        out.no_proposal_reason = "every proposal was dropped by the check: " + "; ".join(f"{out.proposals[i - 1].title}: {', '.join(x)}" for i, x in bad.items())
    step.task(ctx, "suggest", f"{len(proposals)} proposal(s): {'; '.join(p['title'] for p in proposals)}" if proposals else f"none: {out.no_proposal_reason}")
    return {"direction": out.summary, "lessons": out.lessons, "proposals": proposals, "recommended": rec, "no_proposal_reason": out.no_proposal_reason}
