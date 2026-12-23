"""What the dv flow handed to someone else and is still waiting for (docs/spec/dv-flow.md "Hand-offs").

The simulation triage, the unrun-case check and the test review send change requests: an RTL bug to the `rtl` step of the flow that owns the
RTL (`tb.handoff_flow`, default `rtl`), a testbench bug to `tb`, a missing program to `prepare`. They sit in `pipeline.json` (`feedback`)
until that step runs. A request for another flow's step does nothing until you run that flow — and the dv flow did not show it (rv32iv: 10
RTL change requests waited in the rtl flow while dv's simulate looked like it was only failing). `pending` lists them for the simulate step's
Hand-offs tab and its note in the step list.

`merge`: the same bug handed again in a later round (its fix not run yet) replaces the earlier request instead of piling up (rv32iv: 10
entries for about 4 bugs).
"""

from __future__ import annotations

import re

_SCOPE = re.compile(r"^\[(?P<step>[\w.-]+):(?P<unit>[\w.-]+)\]\s*")
_TESTS = re.compile(r"\bTC-\d+\b")
_FROM_DV = ("From the simulation", "From the test review", "From the signoff", "From the mutation")


def tests_of(text: str) -> set[str]:
    return set(_TESTS.findall(text))


def _scope(text: str) -> tuple[str, str] | None:
    m = _SCOPE.match(text)
    return (m.group("step"), m.group("unit")) if m else None


def _body(text: str) -> str:
    return _SCOPE.sub("", text, count=1)


def from_dv(text: str) -> bool:
    return _body(text).startswith(_FROM_DV)


EARLIER = "\n  (said before, same tests, not run yet: "


def _restates(e: str, scope, new_tests: set[str]) -> bool:
    return _scope(e) == scope and from_dv(e) and bool(tests_of(e)) and tests_of(e) <= new_tests


def merge(existing: list[str], text: str) -> tuple[list[str], str]:
    """(`existing` without the earlier requests the new one restates, the new request with what they said). A restatement: the same scope
    (`[rtl:m_soc_bus]`), from the dv flow, about tests all in the new one; what it said is kept inside the new request (an earlier diagnosis
    may be the right one), so there is one request per bug. A request for other tests, or one you wrote, stays as it is."""
    scope, new_tests = _scope(text), tests_of(text)
    if scope is None or not new_tests or not from_dv(text):
        return list(existing), text
    old = [e for e in existing if _restates(e, scope, new_tests)]
    if not old:
        return list(existing), text
    said = []
    for e in old:  # (an earlier merged request: its own earlier part, and its main part)
        main, _, prev = _body(e).partition(EARLIER)
        said += [x for x in [*prev.rstrip(")").split(" | "), main] if x.strip()]
    said = list(dict.fromkeys(x.strip()[:400] for x in said))
    return [e for e in existing if e not in old], text + EARLIER + " | ".join(said) + ")"


def request(engine, step: str, text: str) -> None:
    """engine.request_change, the earlier requests it restates folded into it (`merge`)."""
    old = engine.state.feedback.get(step) or []
    kept, text = merge(old, text)
    if len(kept) != len(old):
        engine.state.feedback[step] = kept
    engine.request_change(step, text)


def owner_flow(engine) -> str:
    from q3tui.flows.dv import uvm

    return str((uvm.tb_options(engine) or {}).get("handoff_flow") or "rtl")


def pending(engine) -> list[dict]:
    """The change requests the dv flow sent that wait for their step: [{target, where, unit, tests, text}], other flows first. `where`: the
    flow that has to run (this flow's own steps: its run takes them by itself)."""
    own = {s.name for s in engine.pipeline_steps}
    rtl_flow = owner_flow(engine)
    out = []
    for step, items in (engine.state.feedback or {}).items():
        for text in items or []:
            if not from_dv(text):
                continue
            sc = _scope(text)
            other = step not in own
            out.append({"target": step, "where": f"{rtl_flow} flow" if other and step == "rtl" else ("this flow" if not other else "another flow"),
                        "unit": sc[1] if sc else "", "tests": sorted(tests_of(text)), "text": _body(text), "other": other})
    return sorted(out, key=lambda r: (not r["other"], r["target"], r["unit"]))


def notice(engine) -> str | None:
    """A short note for the step list and the banner: what waits in another flow."""
    other = [p for p in pending(engine) if p["other"]]
    if not other:
        return None
    units = sorted({p["unit"] or p["target"] for p in other})
    flows = sorted({p["where"] for p in other})
    return (f"{len(units)} fix(es) waiting in the {', '.join(flows)}: {', '.join(units[:4])}{'…' if len(units) > 4 else ''}"
            + (f" ({len(other)} requests)" if len(other) != len(units) else "") + " — run it, then this flow again")


WITHDRAWN = "handoffs_withdrawn.json"  # (schemas/: what a reset of the test plan took back, kept for you to read)


def withdraw(engine, why: str) -> list[dict]:
    """Take back every request this flow sent (`from_dv`) — to another flow's step (an RTL bug for the rtl flow) or to its own steps: the
    tests they were about are gone (the test plan was reset; rv32iv: 12 requests of the deleted tests still waited in the rtl flow). They are
    kept in schemas/handoffs_withdrawn.json; the new tests find what is still wrong. Your own change requests stay."""
    from q3tui.core.project import read_json, write_json

    from datetime import datetime

    gone: list[dict] = []
    for step, items in list((engine.state.feedback or {}).items()):
        keep = [t for t in items or [] if not from_dv(t)]
        took = [t for t in items or [] if from_dv(t)]
        if not took:
            continue
        gone += [{"step": step, "text": t} for t in took]
        if keep:
            engine.state.feedback[step] = keep
        else:
            engine.state.feedback.pop(step, None)
    if gone:
        path = engine.project.schemas_dir / WITHDRAWN
        old = read_json(path, default=[]) or []
        write_json(path, old + [{"at": datetime.now().isoformat(timespec="seconds"), "why": why, "requests": gone}])
        engine.save()
        engine.bus.emit("log", None, message=f"withdrew {len(gone)} hand-off(s) of the old tests ({why}): "
                                             f"{', '.join(sorted({g['step'] for g in gone}))} — kept in {engine.project.rel(path)}")
    return gone

