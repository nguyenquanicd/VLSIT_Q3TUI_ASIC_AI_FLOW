"""Isolated lab: offline DV regression, or a single guarded read-only planning request."""
import argparse
import datetime as dt
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

import anyio

from q3tui.core.config import Config
from q3tui.core.events import EventBus
from q3tui.flows.dv.plain import plan, task, vectors
from q3tui.flows.dv.plain.economy import ShortPlan, COMPACT
from q3tui.llm import runtime

LAB = Path(__file__).resolve().parents[2]
PROJECTS = LAB / "projects"
RV = PROJECTS / "rv_timer"
WORK = LAB / "pilot"
LEDGER = WORK / "dispatch.db"
BIN = Path("/tools/OSS/oss-cad-suite/bin")
START = dt.datetime.fromisoformat("2026-12-28T01:30:00+07:00")
END = dt.datetime.fromisoformat("2026-12-30T00:30:00+07:00")
RESET = [(0, 0), (0x100, 0x10000), (0x104, 0), (0x108, 0), (0x10c, 0xffffffff),
         (0x110, 0xffffffff), (0x114, 0), (0x118, 0)]


def record(status, **fields):
    item = {"time": dt.datetime.now(dt.timezone.utc).isoformat(), "status": status, **fields}
    with (LAB / "logs/pilot.jsonl").open("a") as stream:
        stream.write(json.dumps(item) + "\n")
    print(json.dumps(item), flush=True)


def replay():
    """Lossless round trip on saved grouped cases; no prompts or model calls."""
    totals = dict(cases=0, rows=0, original_bytes=0, compact_bytes=0)
    for path in sorted(PROJECTS.glob("*/schemas/test_plan.json")):
        for raw in json.loads(path.read_text())["test_cases"]:
            if not raw.get("rows") or not raw.get("group"):
                continue
            original = plan.TbCase.model_validate(raw)
            short = original.model_dump(exclude_defaults=True, exclude={"tc_id", "group", "rows"})
            implied = list(dict.fromkeys(r.function for r in original.rows if r.kind not in ("idle", "live_change")))
            if original.functions == implied:
                short.pop("functions", None)
            short["rows"] = [
                {"f": r.function, "k": r.kind, "s": r.stimulus, "e": r.expect,
                 **({"q": r.spec_quote} if r.spec_quote else {}), **({"i": r.id} if r.id != f"c{i}" else {})}
                for i, r in enumerate(original.rows, 1)]
            expanded = ShortPlan.model_validate({"test_cases": [short]}).expand(original.group)
            expanded.test_cases[0].tc_id = original.tc_id
            restored = plan.normalize(expanded.test_cases, set(original.req_ids))[0][0]
            if restored != original:
                raise ValueError(f"compact round trip: {path.parent.parent.name} {original.tc_id}")
            totals["cases"] += 1
            totals["rows"] += len(original.rows)
            totals["original_bytes"] += len(original.model_dump_json().encode())
            totals["compact_bytes"] += len(json.dumps(short, ensure_ascii=False, separators=(",", ":")).encode())
    return totals


def compact_benchmark():
    sizes = [0, 0]
    writer = [0, 0]
    count = 0
    for name in ("rv_timer", "pwm", "riscv", "wdt", "aes"):
        d = json.loads((PROJECTS / name / "schemas/test_plan.json").read_text())
        cases = d["test_cases"]
        reqs = [(x["req_id"], x.get("category", ""), x["text"]) for x in
                json.loads((PROJECTS / name / "schemas/structured_spec.json").read_text())["requirements"]]
        for group in d["groups"]:
            changed = {c["tc_id"] for c in cases if c.get("group") == group["name"]}
            if not changed:
                continue
            count += 1
            selected = [c for c in cases if c["tc_id"] in changed]
            for offset in range(0, len(selected), 6):
                batch = selected[offset:offset+6]
                for i in (0, 1):
                    text = task.group_prompt(cases=batch, paths={c["tc_id"]: plan.file_name(c) for c in batch},
                                             reqs={k: v for k, _, v in reqs}, params={}, spec_files=[], top_path="tb_top.sv",
                                             answers={}, settled="", feedback=[], problems="", existing=set(), cached=True,
                                             compact=bool(i))
                    for c in batch:
                        assert all(r in text for r in c["req_ids"])
                        assert all(fm in text for fm in c["failure_modes"])
                    writer[i] += len(text)
            for i in (0, 1):
                text = task.plan_review_prompt(reqs=reqs, spec_files=[], inventory=d["inventory"], groups=d["groups"],
                                               cases=cases, excluded=[], changed=changed, compact=bool(i))
                for tc in changed:
                    assert tc in text
                sizes[i] += len(text)
    return dict(groups=count, baseline_chars=sizes[0], compact_chars=sizes[1],
                reduction_pct=round(100*(1-sizes[1]/sizes[0]), 2),
                writer_baseline_chars=writer[0], writer_compact_chars=writer[1],
                writer_reduction_pct=round(100*(1-writer[1]/writer[0]), 2))


def sample():
    case = plan.TbCase(tc_id="TC-901", group="reg_map_reset", name="reset_readback",
                       req_ids=["REQ-007", "REQ-020", "REQ-021"],
                       rows=[plan.TbRow(id="c1", function="reset", stimulus="reset, read all", expect="reset values"),
                             plan.TbRow(id="c2", function="cfg", stimulus="write reserved bits", expect="reserved bits zero")],
                       failure_modes=["incorrect reset value", "reserved bits writable"]).model_dump()
    recipe = {"case_hash": vectors.case_hash(case), "witnesses": ["c1", "c2"],
              "rows": {"c1": [dict(address=a, expected=b) for a, b in RESET],
                       "c2": [dict(address=0x100, write=0xffffffff, expected=0x00ff0fff)]}}
    text = vectors.render(case, recipe)
    assert not plan.quality_problems(case, text, strict=True)
    return text


def simulate():
    # Fixed fixture only. No model text is ever compiled or executed.
    harness = Path(__file__).with_name("rv_smoke.sv").read_text().replace("// GENERATED_CASE", sample())
    src = RV / "src/rtl"
    csr = (src / "m_rvt_csr.sv").read_text()
    with tempfile.TemporaryDirectory(dir=WORK) as folder:
        d = Path(folder)
        (d / "smoke.sv").write_text(harness)
        for name, text in [("baseline", csr), ("bad_step", csr.replace("reg_cfg0_step <= 8'h1;", "reg_cfg0_step <= 8'h0;"))]:
            if name != "baseline" and text == csr:
                raise RuntimeError("mutation did not match")
            (d / "csr.sv").write_text(text)
            subprocess.run([BIN / "iverilog", "-g2012", "-s", "smoke", "-o", "sim", "smoke.sv",
                            "csr.sv", src / "m_rvt_core.sv", src / "m_rvt_top.sv"], cwd=d, check=True, timeout=30)
            out = subprocess.run([BIN / "vvp", "sim"], cwd=d, capture_output=True, text=True, timeout=15)
            if name == "baseline":
                if out.returncode or "PASS 9 checks" not in out.stdout:
                    raise RuntimeError(out.stdout[:300] or "baseline failed")
            elif not out.returncode or "c1 read 16'h0100" not in out.stdout:
                raise RuntimeError("reset mutation escaped or failed for the wrong reason")
    return {"baseline_checks": 9, "bad_step_detected": True}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def usage():
    # Read-only. The token never leaves this process except to the fixed HTTPS endpoint.
    token = json.loads((Path.home()/".claude/.credentials.json").read_text())["claudeAiOauth"]["accessToken"]
    request = urllib.request.Request("https://api.anthropic.com/api/oauth/usage", headers={
        "Authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "q3-dv-usage-check/1.0"})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=8) as response:
        data = json.load(response)
    result = {}
    for key in ("five_hour", "seven_day"):
        row = data[key]
        value = row.get("utilization_precise")
        value = float(row["utilization"] if value is None else value)
        if not math.isfinite(value) or not 0 <= value <= 100 or row.get("locked_reason"):
            raise ValueError("quota unavailable")
        result[key] = value
    return result


def allowed(meter):
    return meter["five_hour"] < 10.0 and meter["seven_day"] < 86.5


def pilot_config():
    return Config.model_validate({"llm": {
        "model": "claude-sonnet-5-5", "effort": "low", "max_turns": 1, "enforce_turns": True,
        "max_budget_usd": 0.15, "timeout_s": 90, "wait_for_reset": False,
        "dispatch_ledger": str(LEDGER), "dispatch_limit": 1,
        "env": {"CLAUDE_CODE_MAX_OUTPUT_TOKENS": "2048", "ENABLE_CLAUDEAI_MCP_SERVERS": "false"},
    }, "tb": {"economy": True, "parallel": 1}})


def make_stage(cwd):
    spec = (RV / "spec/spec.md").read_text()
    reset = next(l for l in spec.splitlines() if l.startswith("Reset values (from REF-005)"))
    reqs = [x["req_id"] + ": " + x["text"] for x in json.loads(
        (RV / "schemas/structured_spec.json").read_text())["requirements"] if x["req_id"] in {"REQ-007", "REQ-020"}]
    if len(reqs) != 2 or len(reset) > 1800 or sum(map(len, reqs)) > 1200:
        raise ValueError("unexpected spec format")
    prompt = ("Plan a single directed RV Timer reset readback test for reg_map_reset. Include only two rows: "
              "one read of CFG0 checking STEP=1 and PRESCALE=0, and one read of COMPARE_LOWER0_0 checking 0xFFFFFFFF. "
              "Use kind normal, include failure modes, observe and REQ-007 and REQ-020. Use no tools.\n"
              + COMPACT + "\n" + "\n".join([*reqs, reset]))
    return runtime.Stage("tb_plan_g1", "You are a verification planner. Return the requested JSON only.",
                         prompt, cwd, builtin_tools=[], output_model=ShortPlan, text_json=True,
                         effort="low", max_turns=1, timeout_s=90)


def validate(result):
    cases, warnings = plan.normalize(result.expand("reg_map_reset").test_cases, {"REQ-007", "REQ-020"})
    if warnings or len(cases) != 1:
        raise ValueError("case count or plan warnings")
    c = cases[0]
    rows = [r for r in c.rows if r.kind == "normal"]
    if (set(c.req_ids) != {"REQ-007", "REQ-020"} or len(c.rows) != 2 or len(rows) != 2
            or not c.observe.strip() or c.random or c.test_type != "directed"):
        raise ValueError("missing traceability or wrong scenario")
    cfg = next(r for r in rows if "CFG0" in (r.stimulus + r.function).upper())
    cmp = next(r for r in rows if "COMPARE" in (r.stimulus + r.function).upper())
    fields = re.sub(r"[`_]", "", cfg.expect).lower()
    if (cfg is cmp or not re.search(r"step\s*(?:==?|:|is)\s*1\b", fields) or not re.search(r"prescale\s*(?:==?|:|is)\s*0\b", fields)
            or "ffffffff" not in cmp.expect.replace("_", "").lower()):
        raise ValueError("reset expectation mismatch")
    return c.model_dump()


async def run_live():
    if not START <= dt.datetime.now(dt.timezone.utc) < END:
        record("skipped-outside-window")
        return
    if LEDGER.exists():
        record("skipped-already-reserved")
        return
    before = await anyio.to_thread.run_sync(usage)
    record("before", **before)
    if not allowed(before):
        record("skipped-quota")
        return
    events = EventBus()
    def log(e):
        if e.kind == "llm_done":
            record("usage", turns=e.data["turns"], usage=e.data["usage"])
    events.subscribe(log)
    with tempfile.TemporaryDirectory(dir=WORK) as folder:
        stage = make_stage(Path(folder))
        cfg = pilot_config()
        opts = runtime.build_options(stage, cfg)
        if opts.tools or opts.mcp_servers or opts.max_turns != 1 or opts.max_budget_usd != 0.15:
            raise RuntimeError("unsafe settings")
        finished = anyio.Event()
        async with anyio.create_task_group() as tg:
            async def watch():
                while True:
                    with anyio.move_on_after(25):
                        await finished.wait()
                    if finished.is_set():
                        return
                    meter = await anyio.to_thread.run_sync(usage)
                    record("during", **meter)
                    if not allowed(meter) or meter["five_hour"] >= before["five_hour"] + 1 or meter["seven_day"] >= before["seven_day"] + 0.3:
                        raise RuntimeError("quota stop")
            tg.start_soon(watch)
            try:
                result = await runtime.run_stage(stage, cfg, events.scoped("testplan"))
            finally:
                finished.set()
        (WORK / "response.json").write_text(result.output.model_dump_json(indent=2))
        case = validate(result.output)
        (WORK / "case.json").write_text(json.dumps(case, indent=2))
        record("passed", rows=len(case["rows"]), turns=result.num_turns)


def main(mode):
    os.umask(0o077)
    if mode == "offline":
        cfg = pilot_config()
        opts = runtime.build_options(make_stage(WORK), cfg)
        assert opts.max_turns == 1 and opts.max_budget_usd == 0.15 and not opts.tools and not opts.mcp_servers
        assert not allowed(dict(five_hour=0, seven_day=86.5))
        assert not allowed(dict(five_hour=10, seven_day=10))
        record("offline", **simulate(), **compact_benchmark(), replay=replay())
    elif mode == "meter":
        record("meter", **usage())
    else:
        try:
            anyio.run(run_live)
        finally:
            if LEDGER.exists():
                record("after", **usage())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["offline", "meter", "live"])
    try:
        main(parser.parse_args().mode)
    except Exception as exc:
        if "offline" in sys.argv:
            raise
        while isinstance(exc, BaseExceptionGroup):
            exc = exc.exceptions[0]
        record("stopped", error=type(exc).__name__)
        sys.exit(1)
