"""Task `add_waiver`: one decision per violation (`schemas/<role>_waivers.json`), the AI's proposal first, your mark last.

Deterministic first: the report is ground truth (code reads it, code writes the waivers). One read-only LLM stage per batch of violation groups
reads the RTL, the SDC and the spec, applies the lane's knowledge (`<step>/md/knowledge.md`, yours in `config/sanity/<role>_knowledge.md`) and
proposes, with the system prompt of the lane (`<step>/md/skill.md`):

  waive   safe, with the evidence cited (file:line, signal): you judge the proposal by it   → a `waive_*` command
  fix_rtl the RTL is unprotected                                                             → handoff (the owner flow's rtl step)
  spec    the spec owner has to decide                                                       → handoff (its spec step)
  sdc     a constraint is missing or wrong in the SDC                                        → handoff (constraints/sdc/extra.tcl), or yours
  ask     the AI cannot conclude                                                             → you: a question, or your mark

Your mark on a violation (the Waivers tab, action `sanity_mark`; `reviews/<role>_marks.json`) wins: `waive` with your reason is a waiver as it
is (no LLM); `no_waive` is never waived — the AI proposes what removes it (fix_rtl / spec / sdc) and the step's gate asks you about handing those
to the flow that owns them. Changes propagate as updates: a decision stays while the RTL, the SDC, the knowledge and your mark it was made on are
unchanged; only new violations and the ones with a new answer or mark go to the LLM again."""

from __future__ import annotations

from q3tui.core.project import write_json
from q3tui.flows.sanity.lib import memory, waivers
from q3tui.flows.sanity.lib.base import waivers_json
from q3tui.flows.sanity.lib.lane import answer_of
from q3tui.flows.sanity.lib.waivers import Decision, Review
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext

TASK = ("add_waiver", "one decision per violation: the AI proposes a waiver with its evidence (or a fix, or asks you); your mark — waive / cannot "
                      "waive, with your reason — wins. Every violation waived: back to run_sanity; what cannot be waived: handoff")
BATCH = 40  # violation groups per LLM stage (option `batch`)


def _marked(marks: dict, sig: str) -> tuple[str, str]:
    m = marks.get(sig) or {}
    return (m.get("mark") or "", m.get("reason") or "") if m.get("mark") in waivers.MARKS else ("", "")


def _prompt(step, engine, groups: list[list[dict]], answers: dict[str, str], marks: dict, modules: list[str], prev_by_sig: dict) -> str:
    role, project = step.role, engine.project
    lines = [f"## {role.upper()} violations to decide (the tool's report: ground truth)",
             f"Top `{step.top(engine)}`; RTL modules (src/rtl/<module>.sv): {', '.join(modules)}.",
             ("SDC: " + ", ".join(f"`{project.rel(f)}`" for f in step.sdc_files(engine)) + "; " if step.uses_sdc else "") + "the spec: "
             + ", ".join(f"`{project.rel(f)}`" for f in project.spec_documents()) + "\n"]
    applied = step.applied(engine)
    if applied:
        lines += ["The tool run adds these after the SDC (`" + project.rel(step.setup_script(engine)) + "`; they are part of the constraints, "
                  "do not ask for them in the SDC):", "```tcl", applied, "```\n"]
    for g in groups:
        v = g[0]
        fields = "; ".join(f"{k}={str(x)[:160]}" for k, x in (v.get("fields") or {}).items())
        lines.append(f"- **{v['id']}** {v['severity']} `{v['tag']}`: {v['message'][:300]}" + (f"\n  fields: {fields}" if fields else ""))
        if len(g) > 1:  # (one decision for the group: the tool reports the same kind once per object)
            i = waivers.varying(g, role)
            part = (lambda m: m["message"] if i is None else "".join(waivers._pieces(m, role)[i:i + 1]))
            lines.append(f"  A GROUP of {len(g)} violations: the same `{v['tag']}`, the same text except one object. Your decision for **{v['id']}** "
                         "applies to every member: check that it holds for each; give a member its own decision (by its id) only if it differs. "
                         "Members (their object): " + "; ".join(f"{m['id']} `{part(m)[:100]}`" for m in g))
        sig = waivers.sig_id(role, v)
        mark, why = _marked(marks, sig)
        if mark == "no_waive":
            lines.append(f"  The designer marked it NOT waivable{': ' + why if why else ''} (settled: never waive it; propose what removes it)")
        if answers.get(sig):
            lines.append(f"  The user answered: {answers[sig]} (settled: follow it, do not ask again)")
        lines += memory.tried_lines(project, sig)
        p = prev_by_sig.get(sig)
        if p:  # the same violation was decided before the RTL / SDC changed: the decision is the starting point, not a blank page
            lines.append(f"  Your earlier decision for it: {p['action']}"
                         + (f" ({p.get('rule')})" if p.get("rule") else "") + f" — {(p.get('reason') or '')[:260]}. The RTL, the SDC or the spec changed since: "
                         + ("it was handed to the spec, so read what the spec states now (a value the SDC lacks: `sdc`); " if p.get("handed_off") and p["action"] == "spec" else "")
                         + "check the evidence again and keep the decision if it still holds; change it only for a reason you can cite.")
    lines += ["", waivers.knowledge(step.knowledge_file(), project.config_dir, role)]
    return "\n".join(lines)


def _ask_repeated(d: Decision, v: dict, tries: list[dict]) -> Decision:
    last = tries[-1]
    return Decision(id=d.id, action="ask", reason=f"{len(tries)} RTL / spec request(s) were handed off for this violation and it is still open. "
                    f"Last: {last['kind']}{' in ' + last['module'] if last.get('module') else ''}: {last['text'][:200]}. The review wanted: {d.change or d.reason}"[:600],
                    question=f"{v['tag']} is still open after {len(tries)} hand-off(s) (last: {last['text'][:140]}). How should it be settled?",
                    options=["Decide it in the spec: say what the design must do", "Waive it: give the design reason", "Try another RTL fix: give a hint"])


def _item(step, v: dict, d: dict, answers: dict[str, str], marks: dict) -> dict:
    sig = waivers.sig_id(step.role, v)
    mark, why = _marked(marks, sig)
    return {**d, "id": v["id"], "sig": sig, "answer": answer_of(answers, {**d, "sig": sig}), "handed_off": d.get("handed_off"),
            "mark": mark, "mark_reason": why}


def _checked(step, engine, v: dict, d: Decision | None, modules: list[str], answers: dict[str, str], marks: dict) -> dict:
    """One violation's decision, checked (what the review cannot decide alone becomes a question)."""
    role = step.role
    mark, _why = _marked(marks, waivers.sig_id(role, v))
    d = d or Decision(id=v["id"], action="ask", reason="the review gave no decision for this violation",
                      question=f"The review made no decision for {v['tag']}: {v['message'][:120]}. How should it be handled?")
    if mark == "no_waive" and d.action == "waive":  # (your mark wins: the review may not waive it)
        d = Decision(id=d.id, action="ask", reason=f"you marked it not waivable, and the review proposed no fix (it would waive: {d.reason[:200]})",
                     question=f"{v['tag']} is marked not waivable and the review found nothing to change. What should be done?",
                     options=["Fix the RTL: give a hint", "Decide it in the spec: say what the design must do", "Accept it as open"])
    if d.action == "sdc" and not step.uses_sdc:  # (a lane that reads no constraints: nothing to ask of the SDC)
        d = Decision(id=d.id, action="ask", reason=d.reason, question=d.question or f"{v['tag']}: {d.reason}"[:300])
    if d.action == "fix_rtl" and d.module not in modules:
        d = Decision(id=d.id, action="spec", reason=d.reason, change=f"{d.change} (the review named the module '{d.module}', which is not in the RTL)")
    if d.action == "fix_rtl" and memory.conflicts_with_requirement(d.reason, d.change):
        # its own text says the change goes against a requirement: that is the spec's decision (or yours), never a silent RTL change
        d = Decision(id=d.id, action="spec", reason=d.reason, change=f"{d.change} (an RTL change here would go against a requirement the reason cites: decide the requirement first)")
    if d.action in ("fix_rtl", "spec"):
        tries = memory.repeated(engine.project, waivers.sig_id(role, v), d.action, d.change or d.reason)
        if tries:
            d = _ask_repeated(d, v, tries)
    if d.action == "waive" and not d.reason.strip():
        d = Decision(id=d.id, action="ask", reason="a waiver needs its evidence and none was given", question=f"Waive {v['tag']}: {v['message'][:120]}?")
    if d.action == "waive" and waivers.waive_command(v, {"id": v["id"], **d.model_dump()}, role) is None:
        d = Decision(id=d.id, action="ask", reason=f"waivable by the review ({d.reason[:200]}), but the tool's report does not say which objects it is "
                     "about, so no waive command can be written", question=f"{v['tag']} cannot be waived by command (no objects in the report). Accept it as open?",
                     options=["Yes, accept it as open", "No, fix the RTL"])
    if d.action in waivers.OPEN_ASKING and not d.question.strip():
        d.question = f"{v['tag']}: {d.sdc_request or d.reason}"[:300]
    return _item(step, v, d.model_dump(), answers, marks)


def _validate(step, engine, out: Review, groups: list[list[dict]], modules: list[str], answers: dict[str, str], marks: dict) -> list[dict]:
    by_id = {d.id: d for d in out.decisions}
    items = []
    for g in groups:
        first = len(items)
        for v in g:
            own = v["id"] in by_id
            d = by_id.get(v["id"]) or (by_id[g[0]["id"]].model_copy(update={"id": v["id"]}) if g[0]["id"] in by_id else None)
            items.append(_checked(step, engine, v, d, modules, answers, marks))
            items[-1]["from_group"] = not own
        rep = items[first]
        if len(g) > 1:
            rep["members"] = [v["id"] for v in g]
        for it in items[first + 1:]:  # (a member decided as its group: its question / hand-off is the group's, asked and sent once)
            if it.pop("from_group") and it["action"] == rep["action"] and it["mark"] == rep["mark"]:
                it["group"] = rep["sig"]
                it["answer"] = answer_of(answers, it)
        rep.pop("from_group", None)
    return items


def _yours(step, v: dict, why: str, answers: dict, marks: dict) -> dict:
    """A violation you marked waivable: the waiver is yours (no LLM); one the tool's report cannot name by command stays open, said so."""
    d = Decision(id=v["id"], action="waive", rule="designer", reason=why or "waived by the designer")
    if waivers.waive_command(v, {"id": v["id"], **d.model_dump()}, step.role) is None:
        d = Decision(id=v["id"], action="ask", reason=f"you marked it waivable ({why[:200]}), but the tool's report does not say which objects it is about, "
                     "so no waive command can be written", question=f"{v['tag']} cannot be waived by command (no objects in the report). Accept it as open?",
                     options=["Yes, accept it as open", "No, fix the RTL"])
    return _item(step, v, d.model_dump(), answers, marks)


async def run(step, ctx: StepContext, report: dict) -> tuple[dict, bool]:
    """(the decisions, True when nothing changed against the run before)."""
    engine, project, role = ctx.engine, ctx.project, step.role
    violations = report.get("violations", [])
    prev = step.plan(engine)
    prev = {**prev, "items": prev.get("items") or prev.get("previous", [])}  # (previous: the lane was not run last time)
    answers, marks = step.answers(engine), step.marks(engine)
    rtl, sdc, kn = step.rtl_hash(engine), step.sdc_hash(engine) if step.uses_sdc else "", step.knowledge_hash(engine)
    spec = step.spec_hash(engine)
    respec = prev.get("spec") != spec  # (what was handed to the spec is decided again once the spec changed: it may state the answer now)
    same = prev.get("rtl") == rtl and prev.get("sdc") == sdc and prev.get("knowledge") == kn and not ctx.regenerate
    prev_by_sig = {i["sig"]: i for i in prev.get("items", [])}
    kept: dict[str, dict] = {}
    decided: dict[str, dict] = {}
    todo = []
    for v in violations:
        sig = waivers.sig_id(role, v)
        p = prev_by_sig.get(sig)
        mark, why = _marked(marks, sig)
        if mark == "waive":
            decided[v["id"]] = _yours(step, v, why, answers, marks)
        elif (p and same and not (respec and p["action"] == "spec" and p.get("handed_off")) and (p.get("mark") or "") == mark and (p.get("mark_reason") or "") == why
                and (p["action"] not in waivers.OPEN_ASKING or p.get("answer") == answer_of(answers, p))):
            kept[v["id"]] = _item(step, v, p, answers, marks)
        else:
            todo.append(v)
    modules = sorted(f.stem for f in step.rtl_files(engine))
    size = int(step.options.get("batch") or BATCH)
    grouped = waivers.groups(todo, role)  # (the review decides each group once: `batch` counts groups)
    for n in range(0, len(grouped), size):
        batch = grouped[n:n + size]
        stage = Stage(name=f"{role}_waivers_{n // size + 1}", system_prompt=step.system, prompt=_prompt(step, engine, batch, answers, marks, modules, prev_by_sig),
                      cwd=project.root, builtin_tools=["Read", "Grep", "Glob"], output_model=Review,
                      deny_dirs=[project.src_dir / "tb", project.src_dir / "sva", project.tb_dir, project.model_dir])
        out: Review = (await ctx.llm(stage)).output
        for it in _validate(step, engine, out, batch, modules, answers, marks):
            old = prev_by_sig.get(it["sig"])
            it["handed_off"] = (old or {}).get("handed_off") if old and old["action"] == it["action"] and old.get("change") == it.get("change") else None
            decided[it["id"]] = it
    items = [kept.get(v["id"]) or decided[v["id"]] for v in violations]
    plan = {"role": role, "top": report.get("top"), "rtl": rtl, "sdc": sdc, "spec": spec, "knowledge": kn, "items": items}
    unchanged = not todo and prev.get("items") == items and bool(prev)
    write_json(step.artifact(engine, waivers_json(role)), plan)
    n_waive = sum(i["action"] == "waive" for i in items)
    yours = sum(bool(i["mark"]) for i in items)
    asking = [i["id"] for i in items if i["action"] in waivers.OPEN_ASKING and not i["answer"] and not i.get("handed_off") and not i.get("group") and not i["mark"]]
    sent = sum(i["action"] in ("fix_rtl", "spec") for i in items)
    text = (f"{len(items)} violation(s): {n_waive} waived, {sent} for the RTL / spec, {sum(i['action'] == 'sdc' for i in items)} SDC request(s), "
            f"{len(asking)} question(s) for you" + (f"; {yours} marked by you" if yours else "") + (f" ({len(todo)} decided now, {len(kept)} kept)" if kept else ""))
    ctx.emit("log", message=f"{role.upper()} review: {text}")
    if not violations:
        step.task(ctx, "add_waiver", "no violation: nothing to waive", "skipped")
    else:
        step.task(ctx, "add_waiver", text + (" → run_sanity with the waivers" if n_waive == len(items) else ""), "waiting" if asking else "done")
    return plan, unchanged
