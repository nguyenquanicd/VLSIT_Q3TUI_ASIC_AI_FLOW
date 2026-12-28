"""Deterministic checks for plain DV sign-off. Never ask a model or edit a design.

A plain string blocks until the evidence is right (run the step again); an `accept.Issue` is a judgement you may accept with a reason."""
from __future__ import annotations

import os
from collections import Counter

from q3tui.core.project import read_json, sha256_json
from q3tui.flows.dv.plain import activity, coverage, gen, plan, review, rigor, simulate
from q3tui.flows.dv.plain.accept import Issue
from q3tui.flows.spec.lib import artifacts


def inventory_gaps(dv: dict, proposed: dict) -> list[str]:
    have = {(r["req_id"], plan.fn_key(f)) for r in proposed.get("inventory", []) for f in r["functions"]}
    return [f"{r['req_id']}: missing DV function {f}" for r in dv.get("inventory", [])
            for f in r["functions"] if (r["req_id"], plan.fn_key(f)) not in have]


def quote_issues(cases: list[dict], corpus: str, strict: bool) -> list[str]:
    """Normal mode permits omitted quotes and leaves ones too short to check to `short_quotes`. A quote long enough to check must be
    traceable in either mode."""
    out = []
    for c in cases:
        for row in c.get("rows") or []:
            quote = row.get("spec_quote", "")
            if (strict or (quote and not rigor.too_short(quote))) and (why := rigor.quote_problem(quote, corpus)):
                out.append(Issue(f"{c['tc_id']} {row['id']}: {why}", c["tc_id"]))
    return out


def short_quotes(cases: list[dict]) -> list[str]:
    return [f"{c['tc_id']} {r['id']}" for c in cases for r in c.get("rows") or [] if r.get("spec_quote") and rigor.too_short(r["spec_quote"])]


def notes(project, lay) -> list[str]:
    """Warnings of the report: worth a look, not a blocker."""
    out = []
    cases = (artifacts.read(project, "test_plan.json") or {}).get("test_cases") or []  # (the built plan's rows have no quotes)
    acts = (read_json(lay.schemas / simulate.ACTIVITY, default={}) or {}).get("tests") or []
    if project.cfg.tb.rigor != "strict" and (short := short_quotes(cases)):
        out.append(f"{len(short)} spec quote(s) too short to check: {', '.join(short[:12])}{' …' if len(short) > 12 else ''}")
    out += [f"{a['tc_id']}: no check found behind the tag of {', '.join(a['fm_unlinked'])} — whether it was checked is not known"
            for a in acts if a.get("fm_unlinked")]
    return out


def planning_issues(dv: dict, proposed: dict, cases: list[dict]) -> list[str]:
    out = inventory_gaps(dv, proposed)
    groups = proposed.get("groups") or []
    if dv and plan.group_core(dv.get("groups") or []) != plan.group_core(groups):
        out.append("plan groups differ from the DV spec")
    excluded = {e["req_id"] for e in proposed.get("excluded", [])}
    if dv:
        for rid in sorted(excluded - {e["req_id"] for e in dv.get("excluded", [])}):
            out.append(f"{rid}: simulation exclusion absent from the DV spec")
    inventory = plan.preserve_inventory(dv.get("inventory") or [], proposed.get("inventory") or [])
    for rid, missing in plan.function_gaps(cases, inventory, excluded).items():
        out.append(Issue(f"{rid}: no directed test for {', '.join(missing)}"))
    matrix = plan.matrix(cases, groups, inventory, excluded)
    for group, missing in plan.matrix_gaps(matrix).items():
        out.append(Issue(f"{group}: {len(missing)} missing matrix cells: {', '.join(missing)}"))
    for finding in proposed.get("review") or []:
        if finding.get("severity") == "must":
            tc = finding.get("tc_id") or ""
            out.append(Issue(f"{tc or 'plan'}: mandatory plan review: {finding.get('problem', '')}", tc))
    return out


def run_issues(case: dict, file, text: str, evidence: dict, ok_codes: list[int], recorded: dict) -> list[str]:
    """Recheck the log itself, including rows and FM witnesses, even on a cached pass."""
    tc = case["tc_id"]
    status, why = simulate.judge(text, evidence.get("returncode"), ok_codes, tc)
    if status != "PASS":
        return [f"{tc}: {why}"]
    out = []
    modes = case.get("failure_modes") or []
    act = activity.parse(text, tc, file, modes) or {}
    if recorded != {"tc_id": tc, "status": "PASS", "recorded": True, **act}:
        out.append(f"{tc}: recorded check activity does not match the log")
    if sum(act.get("hits", {}).values()) != act.get("checks_run"):
        out.append(f"{tc}: check hits do not match the check count")
    rows = {r["id"] for r in case.get("rows") or []}
    missed = rows - set((act.get("cases") or {}).get("ran_ids") or [])
    if missed:
        out.append(f"{tc}: planned rows never run: {', '.join(sorted(missed))}")
    if act.get("fm_unchecked"):
        out.append(Issue(f"{tc}: failure modes never checked: {', '.join(act['fm_unchecked'])}", tc))
    if case.get("random") and not act.get("seeds"):
        out.append(f"{tc}: random run has no TC_SEED")
    if activity.unchecked(text, tc):
        out.append(f"{tc}: simulation logged UNCHECKED")
    return out


def inspect(engine, lay) -> list[str]:
    """Reconcile planned, built and run cases before paying for mutation testing."""
    from q3tui.eda.tools import load_tools
    from q3tui.flows.dv.plain.planning import dvspec_step
    from q3tui.steps.common import load_answers, settled_block

    project = engine.project
    dv = artifacts.read(project, "dv_spec.json") or {}
    proposed = artifacts.read(project, "test_plan.json") or {}
    built = artifacts.read(project, "selected_testplan.json") or {}
    spec = artifacts.read(project, "structured_spec.json") or {}
    config = artifacts.read(project, "final_config.json") or {}
    params = {k: str((v or {}).get("value")) for k, v in (config.get("parameters") or {}).items()}
    cases = [c for c in proposed.get("test_cases", []) if plan.applies(c, params)]
    selected = [c for c in built.get("test_cases", []) if c.get("selected")]
    out = planning_issues(dv, proposed, cases)
    known = {r["req_id"] for r in spec.get("requirements") or []}
    sources = [p.read_text(errors="replace") for p in project.spec_documents() if p.is_file()]
    sources.extend(r.get("text", "") for r in spec.get("requirements") or [])
    if step := engine.by_name.get("testplan"):
        sources.extend(load_answers(step._q_paths(engine)[1]).values())
        sources.append(settled_block(engine.settled_questions(step.name)) or "")
        if ((engine.state.step_meta.get(step.name) or {}).get("plan") or {}).get("partial"):
            out.append("planning has not finished")
    out += quote_issues(cases, rigor.corpus_of(sources), project.cfg.tb.rigor == "strict")
    if project.cfg.tb.stream and len(review.approved(cases, review.load(project))) != len(cases):
        out.append("streamed plan has tests without current approval")
    if not known or not config or params != proposed.get("params"):
        out.append("missing requirements or configuration, or plan parameters out of date")
    for c in cases:
        ids = [r["id"] for r in c.get("rows") or []]
        if len(ids) != len(set(ids)) or any(not k for k in ids):
            out.append(f"{c['tc_id']}: missing or duplicate planned row ID")
        if not c.get("req_ids") or set(c["req_ids"]) - known:
            out.append(f"{c['tc_id']}: missing or unknown requirement IDs")
    if dvspec_step(engine) and not dv.get("groups"):
        out.append("missing DV specification or groups")
    if not cases or not selected:
        out.append("no applicable tests or selection")
    if (built.get("compile_check") or {}).get("status") != "pass":
        out.append("testbench compile has not passed")
    for t in selected:
        for finding in t.get("quality_findings") or []:
            if finding.get("severity") == "must":
                out.append(Issue(f"{t['tc_id']}: mandatory testbench review: {finding.get('problem', '')}", t["tc_id"]))
    live = read_json(lay.schemas / simulate.LIVE, default={}) or {}
    entries = (read_json(lay.schemas / "dv_evidence.json", default={}) or {}).get("entries", [])
    evidence = [e for e in entries if e.get("kind") == "run"]
    tests = live.get("tests") or []
    acts = (read_json(lay.schemas / simulate.ACTIVITY, default={}) or {}).get("tests") or []
    recorded = {t["tc_id"]: t for t in acts}
    cov = (artifacts.read(project, coverage.RESULTS) or {}).get("tests") or {}
    groups = coverage.model(project)
    if coverage.enabled(project) and len(groups) != len((artifacts.read(project, coverage.MODEL) or {}).get("groups") or []):
        out.append("coverage model contains an invalid group")
    planned = {c["tc_id"]: c for c in cases}
    expected = Counter(planned.keys())
    if not live.get("ended"):
        out.append("regression has not finished")
    for label, items, key in (("plan", cases, "tc_id"), ("selection", selected, "tc_id"),
                              ("results", tests, "tc_id"), ("activity", acts, "tc_id"), ("evidence", evidence, "name")):
        actual = Counter(t[key] for t in items)
        if actual != expected:
            delta = sorted((expected - actual).keys() | (actual - expected).keys())
            out.append(f"{label}: missing, extra or duplicate test IDs: {', '.join(delta[:12])}")
    if groups and set(cov) != set(planned):
        out.append("functional coverage test IDs differ from the plan")
    for name, content in (("tb_tests.svh", gen.tests_include(selected)), ("tb_run.svh", gen.run_body(selected)),
                          ("tb_common.svh", gen.COMMON), (coverage.FILE, coverage.render(groups))):
        f = lay.tb / name
        if not f.is_file() or f.read_text() != content:
            out.append(f"{name}: generated framework differs from selection or model")
    results = {t["tc_id"]: t for t in tests}
    runs = {e["name"]: e for e in evidence}
    tools = load_tools(project.cfg, project.root)
    if "run" not in tools.roles or "sim" not in tools.roles:
        return out + ["no configured simulator compile or run role"]
    work = lay.sim / "tb"
    if (gen.read_stamp(work) != gen.sources_hash(project.root, lay.tb, lay.rtl)
            or gen.read_stamp_cmd(work) != tools.roles["sim"].cmd):
        out.append("missing or stale compilation record; rerun simulate")
    env = activity.env_checkers(lay.tb)
    fps = simulate.current_fingerprints(engine, lay, selected, tools)
    for t in selected:
        tc = t["tc_id"]
        if tc not in planned:
            continue
        c = planned[tc]
        file = lay.tb / "tests" / plan.file_name(c)
        if (t.get("compile_status") != "pass" or t.get("file") != project.rel(file)
                or any(t.get(k) != c.get(k) for k in ("name", "req_ids", "failure_modes", "test_type", "functions", "observe"))):
            out.append(f"{tc}: selected metadata or compile status disagrees with the plan")
        if not file.is_file():
            out.append(f"{tc}: missing {file.name}")
            continue
        out += [f"{tc}: {why}" for why in plan.source_problems(c, file.read_text(), env=env)]
        result, entry = results.get(tc, {}), runs.get(tc, {})
        if result.get("status") != "PASS" or entry.get("status") != "PASS":
            out.append(f"{tc}: no passing result and evidence")
            continue
        passed = result.get("passed") or {}
        if passed.get("fp") != fps[tc]:
            out.append(f"{tc}: stale simulation inputs; rerun simulate")
        log = lay.sim / "tb" / f"run_{tc}.log"
        if entry.get("log") != project.rel(log) or not log.is_file():
            out.append(f"{tc}: missing or mismatched run log")
            continue
        text = log.read_text(errors="replace")
        if passed.get("log_digest") != simulate.log_digest(text):
            out.append(f"{tc}: changed or unversioned run log; rerun simulate")
        out += run_issues(c, file, text, entry, list(tools.roles["run"].ok_returncodes), recorded.get(tc, {}))
        if groups and cov.get(tc) != (coverage.parse(text, tc) or {"sim": {}, "bins": {}}):
            out.append(f"{tc}: stored functional coverage differs from the log")
    return out


def stamp(engine, lay) -> str:
    """Changes whenever something `inspect` / `closure_issues` read changes: the size and time of every file under the folders they read, the
    simulator commands and the settings. Milliseconds, where the check itself reads and parses every test and log (rv32iv: 6.5 s, at every
    status refresh). For showing the state only: an approval checks the files themselves."""
    from q3tui.eda.tools import load_tools

    project, st = engine.project, engine.state
    seen: list[tuple] = []

    def add(p) -> None:
        try:
            s = os.stat(p)
            seen.append((str(p), s.st_mtime_ns, s.st_size, s.st_ino))
        except OSError:
            seen.append((str(p), None))

    man = read_json(lay.schemas / "sw_manifest.json", default={}) or {}
    prog = project.root / (man.get("prog_dir") or "build/tb/programs")
    prep = next((x for x in engine.pipeline_steps if x.kind == "dv_prepare"), None)
    for top in dict.fromkeys(p for p in (lay.schemas, lay.tb, lay.rtl, prog, prep.sw_dir(engine) if prep else None) if p):
        for d, _, names in os.walk(top):
            for n in names:
                add(os.path.join(d, n))
    work = lay.sim / "tb"
    if work.is_dir():
        for e in os.scandir(work):
            if e.is_file():
                add(e.path)
    for p in project.spec_documents():
        add(p)
    for t in man.get("tests") or []:  # (files a test reads from elsewhere)
        for x in t.get("external") or []:
            add(prog / x)
    for args, _ in simulate.test_plusargs(project).values():
        for a in args:
            if (v := a.partition("=")[2]).startswith("/"):
                add(v)
    tools = load_tools(project.cfg, project.root)
    return sha256_json([sorted(seen, key=str), project.cfg.tb.model_dump(mode="json"), [tools.roles[r].model_dump(mode="json") for r in ("sim", "run") if r in tools.roles],
                        st.accepted_defaults, st.closed_questions, (st.step_meta.get("testplan") or {}).get("plan")])


def mutation_inputs(lay) -> str:
    """Bind mutation results to the validated per-case inputs, including tools and programs."""
    live = read_json(lay.schemas / simulate.LIVE, default={}) or {}
    return sha256_json({t["tc_id"]: (t.get("passed") or {}).get("fp") for t in live.get("tests") or []})


def closure_issues(project, lay, data: dict, mutation: dict) -> list[str]:
    out = [f"{r['req_id']}: {r['status']}" for r in data["coverage_summary"] if r["status"] not in ("verified", "excluded", "partial")]
    # (why a requirement is partial, once each: its mutation score here, its coverage holes below, its failure modes never checked in `inspect`)
    threshold = (mutation.get("score") or {}).get("threshold")
    fc = coverage.current(project) if coverage.enabled(project) else None
    said = {r for t in data["tc_results"] if t["fm_unchecked"] for r in t["req_ids"]}
    said |= {r for g in (fc or {}).get("groups") or [] if g["group"] in fc["below"] for r in g["req_ids"]}
    for r in data["coverage_summary"]:
        if r["status"] != "partial":
            continue
        if None not in (r["mutation_score"], threshold) and r["mutation_score"] < threshold:
            out.append(Issue(f"{r['req_id']}: partial: mutation score {r['mutation_score']} below {threshold}"))
        elif r["req_id"] not in said:
            out.append(f"{r['req_id']}: partial")
    if coverage.enabled(project):
        if not fc or fc["mismatches"] or fc["score"] is None:
            out.append("functional coverage missing or inconsistent")
        else:
            groups = {g.name: g for g in coverage.model(project)}
            out += [Issue(f"functional coverage of {g['group']} ({', '.join(g['req_ids']) or 'no REQ'}) below the goal {fc['goal']}%: "
                          + (coverage.holes_text(g, groups.get(g["group"]), limit=10**6) or f"{g['pct']}%"))
                    for g in fc["groups"] if g["group"] in fc["below"]]
    if project.cfg.tb.mutants:
        from q3tui.flows.dv.plain import mutation as mut

        score = mutation.get("score") or {}
        if mutation.get("status") == "done":
            if (mutation.get("sources") != gen.sources_hash(project.root, lay.tb, lay.rtl)
                    or mutation.get("inputs") != mutation_inputs(lay)):
                out.append("stale mutation inputs")
            recomputed = mut.score(mutation.get("mutants", []), mutation.get("results", {}),
                                   set(mutation.get("equivalent", [])), project.cfg.tb.mutation_threshold)
            if score != recomputed:
                out.append("mutation score disagrees with results or threshold")
        if (mutation.get("status") != "done" or score.get("score") is None
                or score["score"] < project.cfg.tb.mutation_threshold or score.get("compiled", 0) < project.cfg.tb.mutants):
            out.append("mutation testing incomplete or below threshold")
    return out
