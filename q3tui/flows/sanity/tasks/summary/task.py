"""Task `summary`: the lane's result for reading — `reports/<role>_summary.md` (the overview: what was found, what is waived and by whom, what
cannot be waived and where it went, what waits for you, what is open after the waivers; then the issues by kind, then every open issue) and the
full table `reports/<role>_report.md` / `.csv` (lib/table.py: one row per violation with its waiver or what happens to it). The TUI's Summary
and Waivers tabs show the same data (panels.py). Code only."""

from __future__ import annotations

from q3tui.flows.sanity.lib import table, waivers

TASK = ("summary", "the issues and the waivers for reading: reports/<role>_summary.md (overview → by kind → every open issue) and the full "
                   "table reports/<role>_report.md / .csv")


def counts(report: dict, plan: dict, check: dict) -> dict:
    """The overview's numbers (the Summary tab and the report use the same)."""
    items = plan.get("items", [])
    waived = [i for i in items if i["action"] == "waive"]
    return {"found": len(report.get("violations", [])), "infos": report.get("infos", 0),
            "waived": len(waived), "waived_by_you": sum(i.get("mark") == "waive" for i in waived),
            "no_waive": sum(i.get("mark") == "no_waive" for i in items),
            "fix_rtl": sum(i["action"] == "fix_rtl" for i in items), "spec": sum(i["action"] == "spec" for i in items),
            "sdc": sum(i["action"] == "sdc" for i in items),
            "asking": sum(i["action"] in waivers.OPEN_ASKING and not i.get("answer") and not i.get("handed_off") and not i.get("mark") for i in items),
            "handed_off": sum(bool(i.get("handed_off")) for i in items),
            "open": check.get("open", len(items) - len(waived)), "verified": bool(check.get("verified")), "ok": bool(check.get("ok", True)),
            "not_run": check.get("not_run", ""), "warnings": check.get("warnings", 0)}


def by_tag(report: dict, plan: dict) -> list[tuple[str, str, int, int]]:
    """(tag, severity, found, waived) per kind of violation, the most frequent first."""
    by_id = {i["id"]: i for i in plan.get("items", [])}
    rows: dict[str, list] = {}
    for v in report.get("violations", []):
        r = rows.setdefault(v["tag"], [v["tag"], str(v.get("severity", "")).title(), 0, 0])
        r[2] += 1
        r[3] += (by_id.get(v["id"]) or {}).get("action") == "waive"
    return [tuple(r) for r in sorted(rows.values(), key=lambda r: (-r[2], r[0]))]


def verdict(c: dict) -> str:
    if c["not_run"]:
        return f"NOT RUN — {c['not_run']}"
    if not c["found"]:
        return "CLEAN — the tool reports no violation"
    if not c["open"] and c["warnings"] and c["ok"]:
        return f"NO ERROR OPEN — {c['warnings']} of {c['found']} violation(s) are warnings left as they are"
    if not c["open"] and c["verified"] and c["ok"]:
        return f"CLEAN — all {c['found']} violation(s) waived, and the tool ran again with the waivers: nothing left"
    if not c["ok"]:
        return "FAILED — the run with the waivers does not leave what the waivers say (see the check)"
    return f"OPEN — {c['open']} of {c['found']} violation(s) not waived" + (f"; {c['asking']} wait(s) for you" if c["asking"] else "")


def markdown(step, engine, report: dict, plan: dict, check: dict) -> str:
    role, project = step.role, engine.project
    c = counts(report, plan, check)
    lines = [f"# {role.upper()} summary — {report.get('top', '')}", "", f"**{verdict(c)}**", "",
             "| | |", "|---|---|",
             f"| Found | {c['found']} violation(s), {c['infos']} info |",
             f"| Waived | {c['waived']} ({c['waived'] - c['waived_by_you']} proposed by the AI, {c['waived_by_you']} by you) |",
             f"| Cannot be waived | {c['fix_rtl']} RTL fix, {c['spec']} spec, {c['sdc']} SDC ({c['no_waive']} marked by you); {c['handed_off']} handed off |",
             f"| Waiting for you | {c['asking']} |",
             f"| Open after the waivers | {c['open']}" + (" (the tool ran again with the waivers)" if c["verified"] and c["found"] else " (not run with the waivers yet)" if c["found"] else "") + " |",
             f"| Tool | {report.get('tool', '?')}, {report.get('runtime_s', '?')} s; log `{report.get('log', '')}`; script `{project.rel(step.setup_script(engine))}` |"]
    setup = step.setup_plan(engine)
    if setup:
        lines.append(f"| Environment | {len(setup.get('resets') or [])} reset(s), {len(setup.get('blackbox') or [])} black box(es), "
                     f"{len(setup.get('quasi_static') or [])} quasi-static, {len(setup.get('constants') or [])} constant(s), "
                     f"{len(setup.get('reset_synchronizers') or [])} reset synchronizer(s): `{project.rel(step.setup_report(engine))}` |")
    tags = by_tag(report, plan)
    if tags:
        lines += ["", "## By kind", "", "| Name | Severity | Found | Waived | Open |", "|---|---|---|---|---|"]
        lines += [f"| {t} | {sev} | {n} | {w} | {n - w} |" for t, sev, n, w in tags]
    by_id = {i["id"]: i for i in plan.get("items", [])}
    open_ = [v for v in report.get("violations", []) if (by_id.get(v["id"]) or {}).get("action") != "waive"]
    if open_:
        lines += ["", "## Open issues", "", "| No. | Name | Description | What happens |", "|---|---|---|---|"]
        lines += [f"| {v['id']} | {v['tag']} | {table._cell(v['message'])} | {table._cell(table.comment(by_id.get(v['id'])) or 'not reviewed yet')} |" for v in open_]
    if report.get("violations"):
        lines += ["", f"Every violation with its waiver: `{project.rel(step.table_files(engine)[0])}` (`.csv` beside it)."]
    return "\n".join(lines) + "\n"


def write(step, engine, report: dict, plan: dict, check: dict) -> None:
    table.write(step.table_files(engine), step.role, report, plan or None)
    f = step.summary_file(engine)
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(markdown(step, engine, report, plan, check))


def run(step, ctx, report: dict, plan: dict, check: dict) -> None:
    write(step, ctx.engine, report, plan, check)
    step.task(ctx, "summary", f"{verdict(counts(report, plan, check))}; {ctx.project.rel(step.summary_file(ctx.engine))}")
