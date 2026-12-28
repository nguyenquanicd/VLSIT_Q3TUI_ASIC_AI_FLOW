"""dv step `dvspec` (kind `dv_spec`): the DV spec — the plan of the verification, before any test case (docs/spec/dv-flow.md "DV spec").

Spec + requirements + configuration → schemas/dv_spec.json (sections, test plan groups, function inventory, excluded requirements) and
docs/dv_spec.md (rendered by code: `render`).

1. **Review of the spec** (`SpecReview._qa`, stage `tb_dvspec_questions`): every point that changes a test's expected value, stimulus or observation,
   asked at once and blocking — the questions the test plan, the testbench, the review and the triage used to find one by one, each answer then
   updating the spec mid-flow (rv32iv: 9 spec updates). What the spec leaves to the testbench is this step's own decision.
2. **Test plan groups** (`SpecReview._matrix`, stage `tb_dvspec_groups`): the verification matrix — each requirement's functions, the groups with their
   controls, live settings, random domains, shared resources and the cells no test needs; code checks that every requirement planned for is in
   exactly one group and adds each group's spec features (`feature_id` of its requirements: spec feature → requirement → group → test).
3. **The sections of the template** (`template.yaml`, yours: `spec/dv_template.yaml`; stage `tb_dvspec`, then `tb_dvspec_update` with only what changes)
   and each group's strategy (level, checker, method, random constraints, combinations, priority and its reason).

The test plan (`testplan`) plans each group's test cases from it; it no longer reviews the spec or makes the groups (`planning.dvspec_data`).
Changes propagate as updates: a changed requirement, parameter, answer, template or change request asks for a patch of what changes; a new
requirement goes to a group; a removed one leaves its group. A project with a test plan made before the DV spec: the groups, the inventory, the
exclusions and the Q&A's answers are taken from it by code (nothing asked again, no test planned again) and the LLM writes the sections only.
Plain testbench only: with the UVM testbench the verification contract (testplan) stays the plan.
"""

from __future__ import annotations

import json
import re

from pathlib import Path

import yaml
from pydantic import BaseModel, Field

from q3tui.core.project import read_json, sha256_json, write_json
from q3tui.flows.dv.plain import coverage
from q3tui.flows.dv.plain import plan as tb_plan
from q3tui.flows.dv.plain import task as tb_prompts
from q3tui.flows.dv.plain.plan import TbGroup
from q3tui.flows.dv.plain.specqa import QA_ROUNDS, SpecReview
from q3tui.flows.spec.lib import artifacts
from q3tui.flows.spec.lib.base import VlsitStep
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepFailed
from q3tui.steps.common import (Question, assign_question_ids, drop_settled, keep_testbench_choices, load_answers, render_questions, save_answer,
                                settled_block, split_feedback)

DV_SPEC = "dv_spec.json"
DOC = "dv_spec.md"  # in project.docs_dir
TEMPLATE = Path(__file__).parents[1] / "dvspec" / "template.yaml"
USER_TEMPLATE = "dv_template.yaml"  # in project.spec_dir
SYSTEM = tb_prompts.TEXT["DVSPEC_SYSTEM"]


class DvSection(BaseModel):
    id: str = Field(description="The section's id in the template")
    body: str = Field(description="The section's Markdown, without its own heading")


class DvSpecText(BaseModel):
    """An update or the review of the whole document: only the sections that change."""

    sections: list[DvSection] = Field(default_factory=list, description="ONLY the sections whose text changes, each complete")
    groups: list[TbGroup] = Field(default_factory=list, description=(
        "Groups whose strategy (level, checker, method, random_constraints, combinations, priority, priority_reason) you set or change, each in full; "
        "the others are not repeated"))
    questions: list[Question] = Field(default_factory=list, description="Questions found (usually none: the spec was reviewed before)")


class DvSectionText(BaseModel):
    """One section of the template, written."""

    body: str = Field(description="The section's Markdown, without its own heading (subsections ### <n>.<k> …)")
    groups: list[TbGroup] = Field(default_factory=list, description=(
        "Only when the prompt lists groups without a strategy: each of them in full with level, checker, method, random_constraints, "
        "combinations, priority, priority_reason"))
    questions: list[Question] = Field(default_factory=list, description="Questions found (usually none)")


# -- the template ------------------------------------------------------------------------------------------------------------------------

# sections written by code from the test plan, the simulation and the sign-off (where the template puts them; at the end if it has none)
CODE_SECTIONS = {"test_inventory": "Test inventory", "results": "Results", "coverage": "Coverage and assertion status"}
STRATEGY = "strategy"  # the section whose writer also sets the groups' strategy (else: the first written section)


def template_path(project) -> Path:
    mine = project.spec_dir / USER_TEMPLATE
    return mine if mine.is_file() else TEMPLATE


def template_doc(project) -> tuple[str, list[dict]]:
    """(document rules, [{id, title, guidance, code}] in order) — the spec step's template format (yours: spec/dv_template.yaml)."""
    data = yaml.safe_load(template_path(project).read_text()) or {}
    out = []
    for s in data.get("sections") or []:
        if isinstance(s, dict) and s.get("id"):
            sid = str(s["id"])
            out.append({"id": sid, "title": str(s.get("title") or sid), "guidance": " ".join(str(s.get("guidance") or "").split()),
                        "code": sid in CODE_SECTIONS})
    return " ".join(str(data.get("instructions") or "").split()), out


def template(project) -> list[dict]:
    """The sections the LLM writes, in order (the code ones are left out)."""
    return [s for s in template_doc(project)[1] if not s["code"]]


# -- the prompt -----------------------------------------------------------------------------------------------------------------------------


def _req_lines(spec: dict) -> str:
    return "\n".join(f"- {r['req_id']} [{r.get('category', '')}]" + (f" ({r['feature_id']})" if r.get("feature_id") else "") + f": {r.get('text', '')}"
                     for r in spec.get("requirements", []) if r.get("req_id"))


def _outline(rules: str, sections: list[dict]) -> str:
    return ((f"Rules of the document: {rules}\n" if rules else "")
            + "\n".join(f"{i}. `{s['id']}` — {s['title']}" + (" (written by code: do not write it)" if s["code"] else f": {s['guidance']}")
                        for i, s in enumerate(sections, 1)))


WRITE_TASK = "write the document section by section, following the template (this section now, the next ones in the next turns)"


def context_prompt(*, rules: str, sections: list[dict], spec: dict, params: dict[str, str], spec_files: list[str], top: str | None,
                   groups: list[dict], excluded: list[dict], answers: dict[str, str], settled: str, feedback: list[str], existing: str,
                   skills: str, run: str = "") -> str:
    """What every section is written from (the first section's prompt; the next ones continue the same session)."""
    parts = [f"# Task: DV spec — {WRITE_TASK}",
             f"\nSpec: {tb_prompts._spec(spec_files)}" + (f"\nTop module (DUT): `{top}`" if top else ""),
             "\n## Template\n" + _outline(rules, sections),
             "\n## Requirements (the spec feature in brackets)\n" + _req_lines(spec),
             "\n## Parameters (settled)\n" + ("\n".join(f"- {k} = {v}" for k, v in params.items()) or "(none)"),
             "\n## Test groups (already made)\n" + tb_prompts._groups_block(groups)]
    if excluded:
        parts.append("\n## Requirements not verified by simulation\n" + "\n".join(f"- {e['req_id']}: {e.get('reason', '')}" for e in excluded))
    parts.append("\n## Testbench framework (generated by code — already there)\n" + FRAMEWORK + ("\n" + run if run else ""))
    if existing:
        parts.append("\n## The existing testbench (describe what is there — do not redesign it; where it differs from the spec, say so in the "
                     "residual-risk table)\n" + existing)
    if answers:
        parts.append("\n## The user's answers\n" + "\n".join(f"- {k}: {v}" for k, v in answers.items()))
    if settled:
        parts.append(settled)
    if feedback:
        parts.append("\n## " + tb_prompts.KEEP + "Change requests\n" + "\n".join(f"- {f}" for f in feedback))
    if skills:
        parts.append("\n" + skills)
    return "\n".join(parts)


# (rv32iv: the writers listed `baud_div` 0/1 and a spec contradiction as gaps, and left the file plusargs "planned")
OPEN_POINTS = ("OPEN POINTS: a point you meet while writing that neither the spec, its decision / assumption tables, the user's answers nor the "
               "settled decisions decide — DUT behaviour (a value, a timing, a corner case) or a contradiction in the spec → one question in "
               "`questions` (spec_gap, with a proposed default); do not decide it yourself and do not only list it as a risk. A choice of the "
               "testbench (file names, plusargs, limits, how a value is observed) → decide it in the document with its reason; never leave it "
               "\"planned\" or \"to be decided\".")


_HEAD = re.compile(r"\A\s*#{1,2}\s+[^\n]*(?:\n|\Z)")


def clean_body(text: str) -> str:
    """A section's body without a heading of its own at the top: code adds "## <n>. <title>" (rv32iv: two sections began with their own
    "## 4. Component description", so it showed twice). Only a `#` / `##` heading: the body's own subsections are `###`."""
    text = (text or "").strip()
    m = _HEAD.match(text)
    return text[m.end():].strip() if m else text


def section_prompt(sec: dict, n: int, need_strategy: list[str]) -> str:
    k = CODE_PARTS.get(sec["id"], 0)
    out = [f"\n## {tb_prompts.KEEP}Write section `{sec['id']}` — {n}. {sec['title']}",
           f"Guidance: {sec['guidance']}" if sec["guidance"] else "",
           (f"Subsections {n}.1–{n}.{k} are written by code (the framework: file template, macros, running a test — do not repeat them); "
            f"yours are numbered {n}.{k + 1}, {n}.{k + 2} … (### {n}.k Title)." if k else
            f"Subsections numbered {n}.1, {n}.2 … (### {n}.k Title).")
           + " This section only; consistent with the sections already written (names, paths, tasks, macros)."]
    if need_strategy:
        out.append("\nGroups without a strategy — return each in `groups`, whole (level, checker, method, random_constraints, combinations, "
                   "priority, priority_reason), matching this section's method allocation table:\n" + "\n".join(f"- `{g}`" for g in need_strategy))
    out.append("\n" + OPEN_POINTS)
    out.append("\nReturn `body` (Markdown, without the section's own heading)" + (", `groups`" if need_strategy else "")
               + " and `questions` (the open points, if any).")
    return "\n".join(x for x in out if x)


COVERAGE_TASK = """# Task: the functional coverage model of the test plan groups

For each group below, the covergroup that shows its stimulus space and its behaviour were exercised — code turns it into SystemVerilog covergroups
(and measures them on any simulator); the testbench samples it at the group's event.

- `sample_at`: one event the testbench can see at the DUT's ports (a transaction accepted, an instruction retired, a frame sent, a request
  completed), in the spec's terms.
- `points`: what is sampled at that event — the fields, modes, sizes, addresses, kinds and outcomes the group's requirements name (observable at
  the ports or in a transaction; never a DUT internal the spec does not define). `width` / `signed`: the value as sampled.
  `what` is the testbench's definition of the value: say how it is computed, and which value it takes in every case the event leaves it
  undefined (no producer, no data, no previous transaction) — the testbench samples exactly that, and a test plans against it.
- `bins` per point: the spec's legal values and ranges split at their boundaries (minimum, maximum, just inside each), each mode / kind / code,
  the corner cases the requirements name; `array` only for a small set (one bin per value); a value the testbench never produces on purpose
  is `ignore`; `illegal` only for a stimulus value that must never be produced (an observed DUT value that must not occur is a check, not a bin);
  `default` for the rest when it helps (never counted). Values as the inside of an SV value set: `0`, `[2:4]`, `'h10`, `[200:$]`.
- `crosses`: the group's combinations worth seeing together (its `combinations` and `random_constraints`: modes × settings, kind × size,
  back-to-back kinds); `ignore` the combinations the spec makes impossible and the ones the points' own definitions rule out (one point's
  value fixes the other's: a distance to the producer of a source that has no producer is always the no-producer value), the reason in `notes`.
- Every bin must be reachable by a test through the DUT's ports: a bin no test can hit is a hole forever. Keep it to what the group's
  requirements need (a few points, crosses only where the combination matters).
- `req_ids`: the requirements each group's coverage shows were exercised. Names: SV identifiers (cp_<what>, x_<a>_<b>); the group's `name` is
  the test plan group's name, as given."""


def coverage_prompt(groups: list[dict], reqs: dict[str, str], spec_files: list[str], current: dict[str, dict], feedback: list[str],
                    problems: list[str] = ()) -> str:
    parts = [COVERAGE_TASK, f"\nSpecification: {', '.join(spec_files) or 'spec/'} (read the parts you need: fields, ranges, modes, encodings)."]
    for g in groups:
        rows = [f"\n## Group `{g['name']}` — {g.get('title', '')}",
                "Requirements:\n" + "\n".join(f"- {r}: {reqs.get(r, '')}" for r in g.get("req_ids") or []),
                *(f"{k}: {'; '.join(g[k]) if isinstance(g.get(k), list) else g.get(k)}" for k in ("method", "random_domains", "random_constraints",
                                                                                                  "combinations", "controls", "live_settings")
                  if g.get(k))]
        if g["name"] in current:
            rows.append("Its current coverage model (change only what the changes need):\n```json\n" + json.dumps(current[g["name"]], indent=1)[:6000] + "\n```")
        parts += rows
    if feedback:
        parts.append("\n## Change requests\n" + "\n".join(f"- {f}" for f in feedback))
    if problems:
        parts.append("\n## " + tb_prompts.KEEP + "Code found these problems in the model (fix them)\n" + "\n".join(f"- {p}" for p in problems))
    parts.append("\nReturn `groups` (one per group above, whole) and `questions` (usually none).")
    return "\n".join(parts)


def update_prompt(context: str, *, current: dict[str, str], changes: list[str], need_strategy: list[str]) -> str:
    parts = [context.replace(WRITE_TASK, "update it (return only the sections / groups that change)"),
             "\n## The current DV spec\n" + "\n\n".join(f"### `{k}`\n{v}" for k, v in current.items())]
    if changes:
        parts.append("\n## " + tb_prompts.KEEP + "What changed (update the sections and groups it affects)\n" + "\n".join(f"- {c}" for c in changes))
    if need_strategy:
        parts.append("\n## " + tb_prompts.KEEP + "Groups without a strategy (return each whole)\n" + "\n".join(f"- `{g}`" for g in need_strategy))
    parts.append("\n" + OPEN_POINTS)
    parts.append("\nReturn `sections` (only those that change), `groups` (those given or changing a strategy, whole) and `questions` "
                 "(the open points, if any).")
    return "\n".join(parts)


def review_prompt(*, rules: str, sections: list[dict], spec_files: list[str], document: str, run: str = "") -> str:
    return "\n".join([
        "# Task: review the DV spec (the whole document; its sections were written one at a time)",
        f"\nSpec: {tb_prompts._spec(spec_files)} (read what you need to check)", "\n## Template\n" + _outline(rules, sections),
        "\n## DV spec\n" + document,
        "\n## " + tb_prompts.KEEP + "Check",
        "- Consistent across sections: the same component, file, task, macro and signal names, probe paths, cycles / latencies; the API of the "
        "test-writing section matches the tasks of the component section; the method allocation table matches the groups.",
        "- The template: each section has the subsections its guidance asks for; no invented results, test counts or coverage numbers.",
        "- Diagrams match the text: what a module instantiates or includes is drawn inside its box (the DUT inside the testbench top).",
        "- The spec: values, protocols, parameters; DUT behaviour the spec leaves open → `questions` (spec_gap), never decided here.",
        "- Open points: everything the document relies on has a source (the spec, an ASM-…, a question id) or is a recorded choice of this "
        "document; anything without one → ask (`questions`, spec_gap) if it is DUT behaviour, decide it if it is a testbench choice (fix every "
        "\"planned\" / \"to be decided\").",
        "- The framework and the real commands (below): macros, plusargs, `+TC=<tc_id>`, how run.sh and one test are run, log paths — fix any "
        "other command. In every SystemVerilog example: each macro with its backtick, no `TC_REPORT` / `TC_SUMMARY` in a test.",
        "\n## Testbench framework and the project's commands\n" + FRAMEWORK + ("\n" + run if run else ""),
        "\nReturn `sections`: ONLY the sections you change, each whole; `questions`: new questions (usually none); `groups`: empty."])


FRAMEWORK = (
    "- tb_common.svh defines MACROS: in SystemVerilog code each is written with its backtick — `` `TC_CHECK(cond, \"msg\") ``, "
    "`` `TC_CASE(\"id\") ``, `` `TC_SEED(seed) `` (a bare `TC_CHECK(...)` does not compile); `tc_seed` / `tc_rand_n` are functions (no "
    "backtick). A test NEVER calls `` `TC_REPORT `` or `` `TC_SUMMARY ``: tb_run.svh calls `` `TC_REPORT `` after each test, tb_top "
    "`` `TC_SUMMARY `` at the end. The macros: `TC_CHECK(cond, \"msg\")` (false → the test case FAILs, the next checks still run; X/Z also FAILs), `TC_CASE(id)` names "
    "the case running, `TC_SEED(seed)` prints the seed, `tc_seed(default)` (+SEED=<n>), `tc_rand_n(default)` (+TC_RAND=<n>), `TC_REPORT` "
    "prints TC_CHECKS / TC_HIT / TC_CASES / TC_RESULT, `TC_SUMMARY` prints `TC_SUMMARY total= failed=` and calls `$fatal` when a test FAILed.\n"
    "- tb_tests.svh includes each test (src/tb/tests/tc_<nnn>_<name>.sv: one task); tb_run.svh calls them in turn; `+TC=<tc_id>` (a tc_id "
    "like `TC-007`, NOT the task name) runs one test.\n"
    "- The environment (written by the tb step) is UVM-like in plain SystemVerilog: `src/tb/tb_top.sv` (module tb_top: the DUT, clock / "
    "reset, the `include of each component) and ONE file per common component, `src/tb/env/<name>.svh` (driver, monitor, checker / "
    "scoreboard, reference model, program builder …: tasks / functions / always blocks, included INSIDE module tb_top — one compile scope, "
    "every test can use them). Component section: one subsection per file, with its exact file name. Tests only call the components' tasks, "
    "they do not drive the DUT directly.\n"
    "- filelist.f, run.sh (code).\n"
    "- simulate: reads the TC_* lines (a test PASSes only when checks ran and none failed); signoff: mutation of the RTL.")


_ENV_FILE = re.compile(r"(?:src/tb/)?(env/[A-Za-z_]\w*\.svh)")
_CALL = re.compile(r"`([A-Za-z_]\w*)\s*\(")
_FRAMEWORK_CALLS = {"tc_seed", "tc_rand_n"}


def component_files(project) -> list[str]:
    """The component files (`env/<name>.svh`) the DV spec's component section names in its subsection headings; [] without one."""
    d = artifacts.read(project, DV_SPEC) or {}
    comp = (d.get("sections") or {}).get("components") or ""
    return list(dict.fromkeys(m for ln in comp.splitlines() if ln.startswith("###") for m in _ENV_FILE.findall(ln)))


def consistency_problems(current: dict[str, str]) -> list[str]:
    """What code can check across the written sections (rv32iv: the component section described env/rv32_model.svh, the file map of the
    environment section did not list it, and the review did not see it): every component file in both, every call the test rules name
    defined by a component."""
    comp, env, rules = current.get("components") or "", current.get("environment") or "", current.get("test_rules") or ""
    if not comp:
        return []
    heads = [ln for ln in comp.splitlines() if ln.startswith("###")]
    in_comp = {m for ln in heads for m in _ENV_FILE.findall(ln)}
    in_env = set(_ENV_FILE.findall(env))
    out = []
    if env:
        out += [f"the environment section (its file map) does not list `src/tb/{f}`, which the component section describes" for f in sorted(in_comp - in_env)]
        out += [f"the environment section lists `src/tb/{f}`, which has no subsection in the component section" for f in sorted(in_env - in_comp)]
    known = set(re.findall(r"[A-Za-z_]\w*", comp + "\n" + env)) | _FRAMEWORK_CALLS
    calls = {c for c in _CALL.findall(rules) if not c.lower().startswith("tc_")}
    out += [f"the test-writing section names `{c}(…)`, which no component defines" for c in sorted(calls - known)]
    return out


CODE_PARTS = {"test_rules": 3}  # a written section whose first subsections code writes (n.1 … n.k): the LLM writes from n.(k+1)


def framework_part(engine, n: int) -> list[str]:
    """Section n.1–n.3 of "How to write a test", by code: the framework's file layout, the header and tags the code checks, the macros and how
    to run a test — the same for every IP and the same rules the test writers get in their prompt and the code checks enforce (rv32iv: the
    LLM restated them and got them wrong — macros without their backtick, tests calling TC_REPORT, a first line the check refuses)."""
    step = next((s for s in engine.pipeline_steps if getattr(s, "kind", "") == "dv_spec"), None)
    run = run_facts(engine, step.lay(engine)) if step is not None else ""
    example = "\n".join([
        "```systemverilog",
        "// TC-007 | REQ-003, REQ-084",
        "// Purpose  : what is checked and why it matters",
        "// Flow     : the stimulus, step by step",
        "// Checks   : c1 …, c2 … (one line per check)",
        "// Oracle   : the spec clause each expected value comes from",
        "// Deliberate: none | the violation injected on purpose and the checker relaxed for it",
        "// Replay   : the command of the running subsection below with +TC=TC-007",
        "task automatic tc_007_load_use_bubble();",
        "  int unsigned s = tc_seed(1);           // random part only: +SEED=<n> overrides",
        "  `TC_SEED(s)",
        "  for (int i = 0; i < tc_rand_n(20); i++) begin   // +TC_RAND=<n> overrides the count",
        "    `TC_CASE($sformatf(\"r%0d\", i))",
        "    // stimulus through the environment's tasks …",
        "    // FM1: a missing bubble → the stale operand is stored instead of the loaded word",
        "    `TC_CHECK(got === exp, $sformatf(\"c1 load-use result: expected %h, got %h\", exp, got))",
        "  end",
        "endtask",
        "```"])
    return [
        f"### {n}.1 File template",
        "",
        "*Written by code from the testbench framework: the same for every IP, and checked by code on every test file.*",
        "",
        "Each test is one file `src/tb/tests/tc_<nnn>_<name>.sv` (`<nnn>`: the number of its TC id) holding one `task automatic "
        "tc_<nnn>_<name>();` without arguments. `tb_tests.svh` includes it inside module `tb_top`, so a test calls the environment's tasks "
        "directly; `tb_run.svh` calls the tests in turn.",
        "",
        "| Rule | Checked by |",
        "|---|---|",
        "| The first line is `// TC-<nnn> \\| REQ-xxx, REQ-yyy` (its TC id and requirements) | code |",
        "| Every check is `` `TC_CHECK(cond, \"message\") `` on a value the DUT produced, compared with `===` / `!==`; the message gives the "
        "expected and the seen value | code (a constant-true check is refused), reviewer |",
        "| Each failure mode of the test plan has a `// FM<k>: <bug> → <what the buggy DUT shows> instead of <the right value>` tag above "
        "the check that catches it | code |",
        "| Each case of the plan's table runs under `` `TC_CASE(\"<id>\") `` placed before its stimulus | code |",
        "| A random part logs its seed: `s = tc_seed(<default>)` then `` `TC_SEED(s) ``; its case count is `tc_rand_n(<default>)` | code |",
        "| Every wait has a timeout, and a timeout is a failed check | reviewer |",
        "| No `$fatal` / `$finish` in a test; a test never calls `` `TC_REPORT `` or `` `TC_SUMMARY `` (`tb_run.svh` reports each test, "
        "`tb_top` summarises the run); tests do not depend on each other's order | code, reviewer |",
        "",
        example,
        "",
        f"### {n}.2 Framework macros and results",
        "",
        "| Macro / function | Effect |",
        "|---|---|",
        "| `` `TC_CHECK(cond, \"msg\") `` | One check: false, X or Z fails the test; the next checks still run |",
        "| `` `TC_CASE(\"id\") `` | Names the case running now; its failed checks are reported under it |",
        "| `tc_seed(default)`, `` `TC_SEED(s) `` | The seed (`+SEED=<n>`) and its log line |",
        "| `tc_rand_n(default)` | The number of random cases (`+TC_RAND=<n>`) |",
        "| `` `TC_REPORT `` (tb_run.svh) | After each test: `TC_CHECKS`, `TC_HIT`, `TC_CASES`, `TC_RESULT <tc_id> PASS\\|FAIL` |",
        "| `` `TC_SUMMARY `` (tb_top) | At the end: `TC_SUMMARY total= failed=`, non-zero exit when a test failed |",
        "",
        "A test PASSes only when checks ran and none failed; a check that never ran is reported (`TC_HIT`).",
        "",
        f"### {n}.3 Running a test",
        "",
        run,
    ]


def run_facts(engine, lay) -> str:
    """How this project really compiles and runs a test (the tool roles `sim` and `run`, as tb writes run.sh): the reproduction and the
    running sections use these commands, never invented ones."""
    import shlex

    from q3tui.eda.tools import load_tools, render

    work = lay.sim / "tb"
    lines = [f"- `{engine.project.rel(lay.tb / 'run.sh')}` (code; run from the project root, takes NO arguments): compiles once, then runs "
             "each selected test in turn, one `+TC=<tc_id>` run each.",
             f"- Log of each test: `{engine.project.rel(work)}/run_<tc_id>.log`; results: schemas/dv_test_results.json (the simulate step)."]
    try:
        tools = load_tools(engine.project.cfg, engine.project.root)
        v = {"filelist": work / "filelist_tb_abs.f", "top": "tb_top", "files": [], "incdirs": [f"+incdir+{lay.tb.resolve()}"], "workdir": work,
             "project": engine.project.root}
        if tools.roles.get("sim"):
            lines.append(f"- Compile (tool role `sim`): `{shlex.join(render(tools.roles['sim'], v))}`")
        if tools.roles.get("run"):
            lines.append(f"- Run one test (tool role `run`; add `+SEED=<n>` / `+TC_RAND=<n>` after it): "
                         f"`{shlex.join(render(tools.roles['run'], {**v, 'tc': 'TC-007'}))}`")
    except Exception:  # noqa: BLE001 - facts for a prompt: without the tools the writer says "the configured simulator"
        lines.append("- Compile / run commands: tool role `sim` / `run` not configured — write \"the configured simulator\", never invent a command.")
    return "\n".join(lines).replace(str(engine.project.root.resolve()) + "/", "").replace(str(engine.project.root) + "/", "")


# -- the step -------------------------------------------------------------------------------------------------------------------------------


class DvSpecStep(SpecReview, VlsitStep):
    name = "dvspec"
    title = "DV spec"
    kind = "dv_spec"
    deps = ("config",)
    artifact = DV_SPEC
    gate_fields = {"gate_dvspec_approved": True, "gate_dvspec_at": ""}
    q_prefix = "Q-DV"
    qa_stage = "tb_dvspec_questions"
    matrix_stage = "tb_dvspec_groups"
    qa_before = "the DV spec"

    def _plain(self, engine) -> bool:
        from q3tui.flows.dv import uvm

        return uvm.testbench_kind(uvm.tb_options(engine)) == "plain"

    def inputs(self, engine) -> list[Path]:
        p = engine.project
        # the template in use — yours (spec/dv_template.yaml) or the built-in one: a better built-in template updates the DV spec too
        # (rv32iv: the DUT drawn inside tb_top was added to the template; the step said "up to date")
        return [*p.spec_documents(), artifacts.path(p, "structured_spec.json"), artifacts.path(p, "final_config.json"), self._q_paths(engine)[1],
                template_path(p)]

    def outputs(self, engine) -> list[Path]:
        return [f for f in (artifacts.path(engine.project, DV_SPEC), artifacts.path(engine.project, coverage.MODEL), self._q_paths(engine)[2])
                if f.is_file()]

    def reset_files(self, engine) -> list[Path]:
        doc = engine.project.docs_dir / DOC
        return [*self.outputs(engine), *([doc] if doc.is_file() else []), *super().reset_files(engine)]

    def _qa_output(self, engine) -> Path:
        return artifacts.path(engine.project, DV_SPEC)

    def more_to_do(self, engine) -> str | None:
        """The questions are closed and the DV spec is still to write; or functional coverage was switched on (or a DV spec made before it): its
        coverage model is still to make — the next run makes it only."""
        p = engine.project
        if self.qa_closed(engine):
            return "its questions are closed: the DV spec is still to write"
        if coverage.enabled(p) and artifacts.path(p, DV_SPEC).is_file() and not artifacts.path(p, coverage.MODEL).is_file():
            return "the functional coverage model is not made yet"
        return None

    def missing_input(self, engine) -> str | None:
        p = engine.project
        if not artifacts.path(p, "structured_spec.json").is_file():
            return "the parsed spec is needed first (step parse: schemas/structured_spec.json)"
        if not artifacts.path(p, "final_config.json").is_file():
            return "the configuration is needed first (step config: schemas/final_config.json)"
        return None

    def _deny(self, ctx: StepContext, lay) -> list[Path]:
        p = ctx.project
        return [lay.rtl, lay.sva, p.model_dir, p.arch_dir, p.rtl_dir, artifacts.path(p, DV_SPEC)]  # (independence: never the RTL)

    # -- from a test plan made before the DV spec ----------------------------------------------------------------------------------------

    def _adopt(self, ctx: StepContext, snapshot: dict) -> dict:
        """A project whose test plan was made before the DV spec: its groups, inventory and exclusions, and the answers of its Q&A, become the
        DV spec's (code; nothing asked again, no test planned again: the test plan's groups stay as they are)."""
        engine, project = ctx.engine, ctx.project
        tp = next((s for s in engine.pipeline_steps if getattr(s, "kind", "") == "dv_testplan"), None)
        plan = artifacts.read(project, "test_plan.json") or {}
        if tp is None or not plan.get("groups"):
            return {}
        q_json, a_path, _ = self._q_paths(engine)
        tq, ta, _ = (tp._q_paths(engine) if hasattr(tp, "_q_paths") else (None, None, None))
        if tq is not None and tq.is_file() and not q_json.is_file():
            old_q = [q for q in read_json(tq, default=[]) or [] if q.get("code") == "qa"]
            answers = load_answers(ta) if ta is not None else {}
            if old_q:
                write_json(q_json, old_q)
                for q in old_q:
                    if q["id"] in answers:
                        save_answer(a_path, q["id"], answers[q["id"]])
                acc = engine.state.accepted_defaults.get(tp.name, {})
                mine = engine.state.accepted_defaults.setdefault(self.name, {})
                mine.update({k: v for k, v in acc.items() if k in {q["id"] for q in old_q}})
                tq_meta = (engine.state.step_meta.get(tp.name) or {}).get("qa") or {}
                engine.state.step_meta.setdefault(self.name, {})["qa"] = {
                    "hash": sha256_json(snapshot), "rounds": max(int(tq_meta.get("rounds") or 0), QA_ROUNDS), "answered": None}
        pm = (engine.state.step_meta.get(tp.name) or {}).get("plan") or {}
        ctx.emit("log", message=f"DV spec: the test plan's {len(plan['groups'])} group(s), its inventory and exclusions taken as they are "
                                "(no test is planned again); its Q&A's answers are this step's")
        return {"groups": [{k: v for k, v in g.items()} for g in plan["groups"]], "inventory": list(pm.get("inventory") or plan.get("inventory") or []),
                "excluded": list(pm.get("excluded") or plan.get("excluded") or [])}

    def _existing(self, ctx: StepContext) -> str:
        """The testbench as it is (a project that had one before the DV spec): tb_top's helper API with side effects, and the tests by group."""
        from q3tui.flows.dv.plain import topapi

        from q3tui.flows.dv.plain import gen as tb_gen

        top = self.lay(ctx.engine).tb / "tb_top.sv"
        if not top.is_file():
            return ""
        env = [(f, ctx.project.rel(f)) for f in tb_gen.env_files(top.parent) if f.is_file()]
        plan = artifacts.read(ctx.project, "test_plan.json") or {}
        by_group: dict[str, int] = {}
        for c in plan.get("test_cases") or []:
            by_group[c.get("group") or "(none)"] = by_group.get(c.get("group") or "(none)", 0) + 1
        return (topapi.section_files(env)
                + ("\n\nTest theo group: " + ", ".join(f"{g} {n}" for g, n in by_group.items()) if by_group else ""))

    # -- run ------------------------------------------------------------------------------------------------------------------------------

    async def run(self, ctx: StepContext) -> None:
        engine, project = ctx.engine, ctx.project
        if not self._plain(engine):
            artifacts.write(project, DV_SPEC, {"kind": "uvm", "note": "the UVM testbench: its verification contract (testplan) is the plan", "groups": []},
                            check=False)
            ctx.emit("log", message="DV spec: the UVM testbench plans in its verification contract (testplan) — nothing to write here yet")
            return
        lay = self.lay(engine)
        spec = artifacts.read(project, "structured_spec.json")
        config = artifacts.read(project, "final_config.json")
        if not spec or not config:
            raise StepFailed("schemas/structured_spec.json and schemas/final_config.json are needed (steps parse and config)")
        params = {k: str((v or {}).get("value")) for k, v in (config.get("parameters") or {}).items()}
        reqs = {r["req_id"]: r.get("text", "") for r in spec.get("requirements", []) if r.get("req_id")}
        q_json, answers_path, q_md = self._q_paths(engine)
        meta = engine.state.step_meta.setdefault(self.name, {})
        top = (spec.get("metadata") or {}).get("top_module")
        spec_files = [project.rel(p) for p in project.spec_documents()]
        snapshot = {"reqs": {r["req_id"]: [r.get("category"), r.get("sva_hint"), r.get("text")] for r in spec.get("requirements", []) if r.get("req_id")},
                    "params": params, "top": top,
                    # (the features of the groups and the method allocation table follow them — rv32iv: the parser mapped 38 more
                    # requirements to their features, the DV spec stayed "up to date" and its table disagreed with the groups in 6 rows)
                    "features": {r["req_id"]: r.get("feature_id") or "" for r in spec.get("requirements", []) if r.get("req_id")},
                    "decisions": spec_decisions(project.spec_documents())}
        old = artifacts.read(project, DV_SPEC) or {}
        if ctx.regenerate:
            old = {}
        if not old.get("groups") and not ctx.regenerate:
            old = {**old, **self._adopt(ctx, snapshot)}
            if old.get("groups"):
                old["snapshot"] = snapshot  # (taken as they are: they were planned from this spec)

        # 1. the review of the spec: its questions first (blocking: the DV spec waits for the answers or the accepted defaults)
        answers = load_answers(answers_path)
        if await self._qa(ctx, lay, spec, params, top, spec_files, snapshot, q_json, q_md, answers):
            ctx.unchanged = False
            return
        answers = load_answers(answers_path)
        settled = settled_block(engine.settled_questions(self.name))
        _units, general = split_feedback(ctx.feedback, self.name)  # (`[dvspec:coverage] …`: a change of the coverage model)
        qtext = {q["id"]: q["question"] for q in read_json(q_json, default=[]) or []}
        answers_view = {(f"{k} ({qtext[k]})" if k in qtext else k): v for k, v in self._qa_answers(engine, q_json, answers).items()}
        warnings: list[str] = []
        asked: list[Question] = []
        groups: list[dict] = list(old.get("groups") or [])
        inventory: list[dict] = list(old.get("inventory") or [])
        excluded: list[dict] = list(old.get("excluded") or [])
        changes = self._changes(old.get("snapshot"), snapshot)
        wrote = False

        # requirements removed from the spec leave their groups; new ones (and any left out) go to a group
        known = set(reqs)
        for g in groups:
            g["req_ids"] = [r for r in g["req_ids"] if r in known]
        groups = [g for g in groups if g["req_ids"]]
        inventory = [r for r in inventory if r["req_id"] in known]
        excluded = [e for e in excluded if e["req_id"] in known]

        def take_matrix(m) -> None:
            nonlocal groups, inventory, excluded
            if m is None:
                return
            asked.extend(q for q in m.questions if q.question not in {a.question for a in asked})
            more, w_ex = tb_plan.normalize_excluded(m.excluded, known, set())
            warnings.extend(w_ex)
            excluded = list({e["req_id"]: e for e in [*excluded, *more]}.values())
            inventory = tb_plan.merge_inventory(inventory, tb_plan.normalize_inventory(m.inventory, known))
            new_g, w_g = tb_plan.normalize_groups(m.groups, known)
            warnings.extend(w_g)
            groups = tb_plan.merge_groups(groups, new_g)

        # 2. the test plan groups
        if not groups:
            ctx.emit("log", message="DV spec: the test plan groups …")
            take_matrix(await self._matrix(ctx, lay, spec, params, top, spec_files, answers_view, settled, general))
            wrote = True
        for _ in range(2):
            left = tb_plan.ungrouped(groups, set(tb_plan.required_reqs(spec)), {e["req_id"] for e in excluded})
            if not left:
                break
            ctx.emit("log", message=f"DV spec: requirement(s) in no group: {', '.join(left[:12])} — asking for their group")
            take_matrix(await self._matrix(ctx, lay, spec, params, top, spec_files, answers_view, settled, general, ungrouped=left, groups=groups,
                                           inventory=inventory, asked=[q.question for q in asked]))
            wrote = True
        if not groups:
            raise StepFailed("the DV spec's groups stage returned no groups")
        tb_plan.add_features(groups, spec)

        # 3. the sections, one by one in the template's order (one session: each sees the ones before), then a review of the whole document;
        #    afterwards a change asks for a patch of the sections it touches
        rules, outline = template_doc(project)
        sections = [s for s in outline if not s["code"]]
        ids = {s["id"] for s in sections}
        current: dict[str, str] = {k: v for k, v in (old.get("sections") or {}).items() if k in ids}
        missing = [s for s in sections if not (current.get(s["id"]) or "").strip()]
        need_strategy = [g["name"] for g in groups if not (g.get("level") and g.get("checker"))]
        t_hash = sha256_json([rules, outline])
        inputs_hash = sha256_json({"snapshot": _hashed(snapshot), "answers": answers, "template": t_hash, "groups": tb_plan.group_core(groups)})
        if old.get("inputs_hash") and old["inputs_hash"] != inputs_hash and not changes:
            changes = ["the answers, the template or the groups changed (see above)"]
        skills, skill_dirs = tb_prompts.quality_skills(project, dvspec=False)
        context = context_prompt(rules=rules, sections=outline, spec=spec, params=params, spec_files=spec_files, top=top, groups=groups,
                                 excluded=excluded, answers=answers_view, settled=settled, feedback=general,
                                 existing=self._existing(ctx) if not current else "", skills=skills, run=run_facts(engine, lay))

        def stage(name: str, prompt: str, model, resume: str | None = None) -> Stage:
            return Stage(name=name, system_prompt=SYSTEM, cwd=project.root, builtin_tools=["Read", "Grep", "Glob"], output_model=model,
                         deny_dirs=self._deny(ctx, lay), add_dirs=skill_dirs, max_turns=ctx.cfg.tb.max_turns, prompt=prompt, resume=resume)

        def take_groups(got: list[TbGroup]) -> None:
            nonlocal groups
            by_name = {g["name"]: g for g in groups}
            for g in got:  # (the strategy of a group; its requirements change only by a change request)
                key = tb_plan.fn_key(g.name)
                if key not in by_name:
                    if general:
                        new_g, w_g = tb_plan.normalize_groups([g], known)
                        warnings.extend(w_g)
                        groups = tb_plan.merge_groups(groups, new_g)
                    continue
                d = g.model_dump()
                tgt = by_name[key]
                for k in tb_plan.GROUP_STRATEGY + ("title",):
                    if d.get(k):
                        tgt[k] = d[k]
                if general:  # (a change request may move requirements or change what the group covers)
                    new_g, w_g = tb_plan.normalize_groups([g], known)
                    warnings.extend(w_g)
                    groups = tb_plan.merge_groups(groups, [{**tgt, **{k: new_g[0][k] for k in tb_plan.GROUP_CORE}}])
            tb_plan.add_features(groups, spec)

        def take_patch(out: DvSpecText | None) -> list[str]:
            if out is None:
                return []
            done = []
            for sec in out.sections:
                if sec.id in ids and sec.body.strip():
                    current[sec.id] = clean_body(sec.body)
                    done.append(sec.id)
                elif sec.id not in ids:
                    warnings.append(f"DV spec: section `{sec.id}` is not in the template — left out")
            take_groups(out.groups)
            asked.extend(q for q in out.questions if q.question not in {a.question for a in asked})
            return done

        if current and (changes or general or need_strategy):
            ctx.emit("log", message="DV spec: updating the sections the change touches …")
            res = await ctx.llm(stage("tb_dvspec_update", update_prompt(context, current=current, changes=changes, need_strategy=need_strategy),
                                      DvSpecText))
            done = take_patch(res.output)
            ctx.emit("log", message="DV spec: updated " + (", ".join(f"`{x}`" for x in done) or "no section"))
            need_strategy = [g["name"] for g in groups if not (g.get("level") and g.get("checker"))]
            wrote = True
        if missing:
            fresh = len(missing) == len(sections)
            number = {s["id"]: i for i, s in enumerate(outline, 1)}
            strat = next((s["id"] for s in missing if s["id"] == STRATEGY), missing[0]["id"]) if need_strategy else None
            session: str | None = None
            for k, sec in enumerate(missing, 1):
                ctx.emit("log", message=f"DV spec: writing section {number[sec['id']]}. {sec['title']} ({k}/{len(missing)}) …")
                prompt = section_prompt(sec, number[sec["id"]], need_strategy if sec["id"] == strat else [])
                res = await ctx.llm(stage("tb_dvspec", prompt if session else context + "\n" + prompt, DvSectionText, resume=session))
                session = res.session_id or session
                out: DvSectionText | None = res.output
                if out is not None and out.body.strip():
                    current[sec["id"]] = clean_body(out.body)
                    take_groups(out.groups)
                    asked.extend(q for q in out.questions if q.question not in {a.question for a in asked})
            wrote = True
            if fresh and len(current) > 1 and ctx.cfg.spec.self_review:
                ctx.emit("log", message="DV spec: reviewing the whole document (returns only the sections it changes) …")
                doc = "\n\n".join(f"<!-- section: {s['id']} -->\n## {number[s['id']]}. {s['title']}\n\n"
                                   + ("(written by code, not yours to change:)\n" + "\n".join(framework_part(engine, number[s["id"]]))
                                      + "\n(the section's own text:)\n" if s["id"] in CODE_PARTS else "") + current[s["id"]]
                                   for s in sections if current.get(s["id"]))
                res = await ctx.llm(stage("tb_dvspec_review", review_prompt(rules=rules, sections=outline, spec_files=spec_files, document=doc,
                                                        run=run_facts(engine, lay)),
                                          DvSpecText))
                done = take_patch(res.output)
                ctx.emit("log", message="DV spec: the review changed " + (", ".join(f"`{x}`" for x in done) or "no section"))
        if coverage.enabled(project):  # 4. the functional coverage model: the groups new or changed since it was made
            wrote = await self._coverage_model(ctx, stage, groups, reqs, spec_files, _units.get("coverage", []), warnings, asked) or wrote
        probs = consistency_problems(current) if wrote else []
        if probs:  # (one fix: the sections that disagree, by code)
            ctx.emit("log", message=f"DV spec: {len(probs)} inconsistenc(ies) between sections found by code; fixing …")
            res = await ctx.llm(stage("tb_dvspec_update", update_prompt(context, current=current, changes=[
                "code found (make the sections agree; change only what these touch): " + p for p in probs], need_strategy=[]), DvSpecText))
            done = take_patch(res.output)
            ctx.emit("log", message="DV spec: fixed in " + (", ".join(f"`{x}`" for x in done) or "no section"))
            warnings += [f"DV spec: {p}" for p in consistency_problems(current)]
        for s in sections:
            if not (current.get(s["id"]) or "").strip():
                warnings.append(f"DV spec: section `{s['id']}` ({s['title']}) was not written")
        for g in groups:
            if not (g.get("level") and g.get("checker")):
                warnings.append(f"DV spec: group {g['name']} has no level / checker")
        for w in warnings:
            ctx.emit("warning", message=w)

        md = {"ip_name": (spec.get("metadata") or {}).get("ip_name") or top or "", "gate_dvspec_approved": False, "gate_dvspec_at": None}
        gate = engine.state.gates.get(self.name)
        if gate and gate.status == "approved" and not wrote:
            md.update({k: v for k, v in (old.get("metadata") or {}).items() if k.startswith("gate_dvspec")})
        inputs_hash = sha256_json({"snapshot": _hashed(snapshot), "answers": answers, "template": t_hash, "groups": tb_plan.group_core(groups)})
        artifacts.write(project, DV_SPEC, {"metadata": md, "snapshot": snapshot, "inputs_hash": inputs_hash, "template": [s["id"] for s in outline],
                                           "sections": current, "groups": groups, "inventory": inventory, "excluded": excluded,
                                           "warnings": warnings}, check=False)
        self._write_questions(ctx, q_json, answers_path, q_md, asked, wrote)
        render(engine)
        ctx.unchanged = not wrote
        ctx.emit("log", message=f"DV spec: {len(current)}/{len(sections)} section(s), {len(groups)} group(s) covering "
                                f"{len({r for g in groups for r in g['req_ids']})} requirement(s), {len(excluded)} not simulated — {project.rel(project.docs_dir / DOC)}")

    async def _coverage_model(self, ctx: StepContext, stage, groups: list[dict], reqs: dict[str, str], spec_files: list[str], general: list[str],
                              warnings: list[str], asked: list) -> bool:
        """The coverage model (schemas/dv_coverage_model.json): a covergroup per test plan group. Update, not re-run: only the groups whose
        requirements or strategy changed (each group's `basis` hash), the new ones, or all of them for a change request; a group gone is dropped.
        Code checks the answer (`coverage.problems`) and asks once for the fixes. True when the model changed."""
        project = ctx.project
        old = artifacts.read(project, coverage.MODEL) or {}
        have = {g["name"]: g for g in old.get("groups") or [] if isinstance(g, dict) and g.get("name")}
        basis = {g["name"]: sha256_json({"group": {k: g.get(k) for k in (*tb_plan.GROUP_CORE, *tb_plan.GROUP_STRATEGY)},
                                         "reqs": {r: reqs.get(r) for r in g.get("req_ids") or []}}) for g in groups}
        # (a group asked for once and not returned keeps its basis too: not asked again every run — the warning says so; a change request asks again)
        todo = [g for g in groups if (old.get("basis") or {}).get(g["name"]) != basis[g["name"]]] if not general else list(groups)
        gone = [n for n in have if n not in basis]
        if not todo and not gone:
            return False
        if todo:
            ctx.emit("log", message=f"DV spec: the functional coverage model of {len(todo)} group(s) …")
        session: str | None = None
        for i in range(0, len(todo), 6):
            batch = todo[i:i + 6]
            names = {g["name"] for g in batch}
            prompt = coverage_prompt(batch, reqs, spec_files, {n: have[n] for n in names if n in have}, general)
            res = await ctx.llm(stage("tb_dvspec_coverage", prompt, coverage.CovModel, resume=session))
            session = res.session_id or session
            got = {g.name: g for g in (res.output.groups if res.output else []) if g.name in names}
            probs = coverage.problems(list(got.values()))
            if probs:
                ctx.emit("log", message=f"DV spec: {len(probs)} problem(s) in the coverage model; fixing …")
                res = await ctx.llm(stage("tb_dvspec_coverage", coverage_prompt(batch, reqs, spec_files, {n: g.model_dump() for n, g in got.items()},
                                                                                [], probs), coverage.CovModel, resume=session))
                got |= {g.name: g for g in (res.output.groups if res.output else []) if g.name in names}
                warnings += [f"DV spec: coverage model: {p}" for p in coverage.problems(list(got.values()))]
            for n in sorted(names - set(got)):
                warnings.append(f"DV spec: no coverage model was returned for group {n}" + (" (the old one is kept)" if n in have else "")
                                + " — a change request `[dvspec:coverage] …` asks again")
            for n, g in got.items():
                have[n] = g.model_dump()
            asked.extend(q for q in (res.output.questions if res.output else []) if q.question not in {a.question for a in asked})
        model = {"groups": [have[g["name"]] for g in groups if g["name"] in have], "basis": basis}
        if model == {k: old.get(k) for k in ("groups", "basis")}:
            return False
        artifacts.write(project, coverage.MODEL, model, check=False)
        ctx.emit("log", message=f"DV spec: coverage model — {len(model['groups'])} group(s), "
                                f"{sum(len(g.get('points') or []) for g in model['groups'])} coverpoint(s), "
                                f"{sum(len(g.get('crosses') or []) for g in model['groups'])} cross(es)")
        return True

    @staticmethod
    def _changes(old_snap: dict | None, new: dict) -> list[str]:
        if not old_snap:
            return []
        out = []
        a, b = old_snap.get("reqs", {}), new["reqs"]
        out += [f"new requirement {r}: {b[r][2]}" for r in sorted(set(b) - set(a))]
        out += [f"{r} was removed" for r in sorted(set(a) - set(b))]
        out += [f"{r} changed: {b[r][2]} (was: {a[r][2]})" for r in sorted(set(a) & set(b)) if a[r] != b[r]]
        fa, fb = old_snap.get("features"), new.get("features") or {}
        if fa is None and any(fb.values()):  # (a DV spec from before the features were followed)
            out.append("the requirements' features (feature → requirement → group) may have changed: make every feature named in the "
                       "document agree with the groups' features")
        elif fa is not None:
            out += [f"{r} now belongs to {fb[r] or 'no feature'} (was {fa.get(r) or 'no feature'})" for r in sorted(set(fa) & set(fb))
                    if (fa.get(r) or "") != (fb[r] or "")]
        da, db = old_snap.get("decisions"), new.get("decisions") or {}
        if da is not None:  # (a DV spec from before the decisions were followed: nothing to compare with)
            out += [f"spec decision {k} is new: {db[k]}" for k in sorted(set(db) - set(da))]
            out += [f"spec decision {k} was removed" for k in sorted(set(da) - set(db))]
            out += [f"spec decision {k} changed: {db[k]} (was: {da[k]})" for k in sorted(set(da) & set(db)) if da[k] != db[k]]
        out += [f"parameter {k} = {new['params'].get(k)} (was {old_snap.get('params', {}).get(k)})"
                for k in sorted(set(old_snap.get("params", {})) | set(new["params"])) if old_snap.get("params", {}).get(k) != new["params"].get(k)]
        return out

    def _write_questions(self, ctx: StepContext, q_json: Path, answers_path: Path, q_md: Path, asked: list[Question], wrote: bool) -> None:
        engine = ctx.engine
        prev = read_json(q_json, default=[]) or []
        answers = load_answers(answers_path)
        kept = [q for q in prev if q.get("code") == "qa" or not wrote or q["id"] in answers]
        new: list[Question] = []
        if wrote and asked:
            keep_testbench_choices(asked, ctx.emit)  # (the testbench's own choices are this step's decisions)
            fresh, _dropped = drop_settled(asked, engine.settled_questions(self.name))
            new = [q for q in fresh if q.question not in {k["question"] for k in kept}]
        ided = assign_question_ids(new, [Question.model_validate(q) for q in prev], self.q_prefix)
        entries = kept + [q.model_dump() for q in ided if q.id not in {k["id"] for k in kept}]
        if entries or q_json.is_file():
            write_json(q_json, entries)
        qs = [Question.model_validate(q) for q in entries]
        if qs:
            q_md.write_text(render_questions(qs, answers, f"Open questions — {self.title}", engine.state.accepted_defaults.get(self.name, {})))
        open_q = [q for q in qs if q.id not in answers]
        ctx.emit("questions", count=len(open_q), blocking=sum(q.blocking for q in open_q))


_ROW_ID = re.compile(r"^\|\s*([A-Z][A-Z0-9]*-\d+[a-z]?)\s*\|(.*)$")


def spec_decisions(paths) -> dict[str, str]:
    """The rows of the spec documents' tables keyed by an id that is not a requirement's (ASM-…, DEP-…): the assumptions and decisions the DV spec
    and its monitors rely on. A change there reaches the DV spec update like a changed requirement (rv32iv: the RTL flow's decision made ASM-037
    "wdata tied to 1, we a short pulse"; no requirement text changed, the DV spec updated only its introduction, and a monitor rule checking
    we == wdata every cycle failed 180 tests)."""
    out: dict[str, str] = {}
    for p in paths:
        try:
            lines = Path(p).read_text(errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            m = _ROW_ID.match(line.strip())
            if m and not m.group(1).startswith("REQ-"):
                out.setdefault(m.group(1), " ".join(m.group(2).replace("|", " ").split())[:500])
    return out


def _hashed(snapshot: dict) -> dict:
    """The snapshot as the inputs hash sees it: the decisions are compared one by one (`_changes`), so a DV spec written before they were followed
    is not \"changed\" by their arrival."""
    return {k: v for k, v in snapshot.items() if k != "decisions"}


# -- the document (code) ----------------------------------------------------------------------------------------------------------------


def _cell(x) -> str:
    return str(x if x not in (None, "") else "–").replace("|", "\\|").replace("\n", " ")


def _table(head: list[str], rows: list[list]) -> str:
    return "\n".join(["| " + " | ".join(head) + " |", "|" + "---|" * len(head), *("| " + " | ".join(_cell(c) for c in r) + " |" for r in rows)])


def trace(engine) -> list[dict]:
    """Spec feature → requirements → group → test cases → result, one row per requirement (code: the requirements' feature_id, the DV spec's
    groups, the test plan, the last simulation)."""
    p = engine.project
    spec = artifacts.read(p, "structured_spec.json") or {}
    dv = artifacts.read(p, DV_SPEC) or {}
    plan = artifacts.read(p, "test_plan.json") or {}
    res = read_json(p.schemas_dir / "dv_test_results.json", default={}) or {}
    status = {t["tc_id"]: t.get("status") for t in res.get("tests") or [] if t.get("tc_id")}
    group_of = {r: g["name"] for g in dv.get("groups") or [] for r in g.get("req_ids") or []}
    ex = {e["req_id"]: e.get("reason", "") for e in dv.get("excluded") or []} | {e["req_id"]: e.get("reason", "") for e in plan.get("excluded") or []}
    tests: dict[str, list[str]] = {}
    for c in plan.get("test_cases") or []:
        if c.get("selected", True):
            for r in c.get("req_ids") or []:
                tests.setdefault(r, []).append(c["tc_id"])
    out = []
    for r in spec.get("requirements", []):
        rid = r.get("req_id")
        if not rid:
            continue
        ts = tests.get(rid, [])
        st = [status.get(t) for t in ts]
        result = ("excluded" if rid in ex and not ts else "no test" if not ts else "PASS" if st and all(s == "PASS" for s in st)
                  else "FAIL" if any(s in ("FAIL", "TIMEOUT", "ERROR") for s in st) else "not run" if not any(st) else "partial")
        out.append({"feature": r.get("feature_id") or "", "req_id": rid, "group": group_of.get(rid, ""), "tests": ts, "result": result,
                    "reason": ex.get(rid, "")})
    return out


def _inventory(engine, dv: dict, n: int) -> list[str]:
    """(code) The test plan groups and their strategy, the traceability, every test."""
    p = engine.project
    plan = artifacts.read(p, "test_plan.json") or {}
    cases = [c for c in plan.get("test_cases") or [] if c.get("selected", True)]
    res = read_json(p.schemas_dir / "dv_test_results.json", default={}) or {}
    st = {t["tc_id"]: t for t in res.get("tests") or [] if t.get("tc_id")}
    by_group: dict[str, list[dict]] = {}
    for c in cases:
        by_group.setdefault(c.get("group") or "", []).append(c)
    out = [f"### {n}.1 Test plan groups", "",
           _table(["Group", "Priority", "Level", "Checker", "Method", "Spec features", "Requirements", "Tests"],
                  [[g["name"], tb_plan.split_priority(g.get("priority") or "")[0], g.get("level"), g.get("checker"), g.get("method"), ", ".join(g.get("features") or []),
                    ", ".join(g.get("req_ids") or []), len(by_group.get(g["name"], []))] for g in dv["groups"]])]
    for k, g in enumerate(dv["groups"], 1):
        out += ["", f"#### {n}.1.{k} {g['name']}" + (f" — {g['title']}" if g.get("title") else "")]
        prio, why = tb_plan.split_priority(g.get("priority") or "", g.get("priority_reason") or "")
        if prio:
            out.append(f"- **Priority:** {prio}" + (f" — {why}" if why else ""))
        for key, label in (("controls", "Controls (each: an idle case)"), ("live_settings", "Settings changed while running"),
                           ("random_domains", "Random domains"), ("random_constraints", "Random constraints"), ("combinations", "Combinations"),
                           ("shares", "Shared with other groups (a combined test each)")):
            if g.get(key):
                out.append(f"- **{label}:** " + "; ".join(g[key]))
        if g.get("not_applicable"):
            out.append("- **Not needed:** " + "; ".join(f"{x.get('function') or 'group'} / {x.get('kind')}: {x.get('reason')}" for x in g["not_applicable"]))
    if dv.get("excluded"):
        out += ["", "Not verified by simulation:", "", _table(["Requirement", "Reason"], [[e["req_id"], e.get("reason")] for e in dv["excluded"]])]
    rows = trace(engine)
    out += ["", f"### {n}.2 Traceability", "", "Spec feature → requirement → group → test cases → result of the last simulation.", "",
            _table(["Feature", "Requirement", "Group", "Tests", "Result"],
                   [[r["feature"], r["req_id"], r["group"], ", ".join(r["tests"]) or (f"excluded: {r['reason']}" if r["reason"] else ""), r["result"]]
                    for r in rows])]
    out += ["", f"### {n}.3 Tests", ""]
    if not cases:
        out.append("No test plan yet.")
    else:
        out.append(_table(["Test", "Group", "Type", "Requirements", "Description"],
                          [[c["tc_id"], c.get("group"), c.get("test_type") or "directed", ", ".join(c.get("req_ids") or []),
                            (c.get("description") or "")[:160]] for c in cases]))
    return out


def _results(engine, dv: dict, n: int) -> list[str]:
    """(code) The last simulation: by status, by group, by spec feature, and each test's result."""
    p = engine.project
    plan = artifacts.read(p, "test_plan.json") or {}
    cases = [c for c in plan.get("test_cases") or [] if c.get("selected", True)]
    res = read_json(p.schemas_dir / "dv_test_results.json", default={}) or {}
    st = {t["tc_id"]: t for t in res.get("tests") or [] if t.get("tc_id")}
    if not cases or not st:
        return ["Not run yet."]
    status = lambda c: (st.get(c["tc_id"]) or {}).get("status") or "not run"  # noqa: E731
    counts: dict[str, int] = {}
    for c in cases:
        counts[status(c)] = counts.get(status(c), 0) + 1
    out = [f"### {n}.1 Summary", "", "Last simulation: " + ", ".join(f"{v} {k}" for k, v in sorted(counts.items()))
           + (f" (ended {res.get('ended')})" if res.get("ended") else ""), ""]
    kinds = sorted(counts)
    groups: dict[str, dict[str, int]] = {}
    for c in cases:
        row = groups.setdefault(c.get("group") or "–", {})
        row[status(c)] = row.get(status(c), 0) + 1
    out += [_table(["Group", *kinds], [[g, *(row.get(k, 0) for k in kinds)] for g, row in groups.items()])]
    by_feat: dict[str, list[str]] = {}
    for r in trace(engine):
        by_feat.setdefault(r["feature"] or "(no feature)", []).append(r["result"])
    out += ["", f"### {n}.2 By spec feature", "", _table(["Feature", "Requirements", "Passing", "Failing", "No test"],
                                                         [[f, len(rs), sum(x == "PASS" for x in rs), sum(x == "FAIL" for x in rs),
                                                           sum(x == "no test" for x in rs)] for f, rs in sorted(by_feat.items())])]
    out += ["", f"### {n}.3 Per test", "", _table(["Test", "Group", "Result", "Note"],
                                                 [[c["tc_id"], c.get("group"), status(c), ((st.get(c["tc_id"]) or {}).get("note") or "")[:120]]
                                                  for c in cases])]
    return out


def _functional(engine) -> list[str]:
    """(code) The functional coverage model (a covergroup per group) and, after a simulation, each group's coverage."""
    groups = coverage.model(engine.project)
    if not groups:
        return ["Functional coverage: " + ("no model yet." if coverage.enabled(engine.project) else "switched off (tb.coverage).")]
    cur = coverage.current(engine.project) or {}
    pct = {g["group"]: g["pct"] for g in cur.get("groups") or []} if cur.get("at") else {}
    rows = [[f"`{g.name}`", " ".join(g.sample_at.split()), ", ".join(f"{p.name} ({len(coverage.point_bins(p))})" for p in g.points),
             ", ".join(f"{x.name} ({len(coverage.cross_bins(g, x))})" for x in g.crosses) or "–", ", ".join(g.req_ids) or "–",
             f"{pct[g.name]}%" if g.name in pct else "–"] for g in groups]
    head = (f"Functional coverage: {cur['score']}% (goal {cur['goal']}%), merged over every passing test — reports/dv_coverage.md."
            if pct else f"Functional coverage: not measured yet (goal {getattr(engine.project.cfg.tb, 'coverage_goal', 100.0)}%).")
    return [head, "", f"The covergroups (generated into src/tb/{coverage.FILE} from schemas/{coverage.MODEL}; in brackets: the bins that count):", "",
            _table(["Group", "Sampled at", "Coverpoints", "Crosses", "Requirements", "Coverage"], rows)]


def _coverage(engine, dv: dict, n: int) -> list[str]:
    """(code) The functional coverage, then the sign-off: mutation, each requirement's status, what was not verified."""
    rep = read_json(engine.project.schemas_dir / "dv_verification_report.json", default={}) or {}
    fun = _functional(engine)
    if not rep:
        return [*fun, "", "No sign-off yet."]
    out = [*fun, ""]
    summ = (rep.get("mutation") or {}).get("summary") or {}
    if summ:
        out.append(f"Mutation: score {summ.get('score')} (threshold {summ.get('threshold')}), {summ.get('caught')} caught, "
                   f"{summ.get('survived')} survived, {summ.get('equivalent')} equivalent.")
    cov = rep.get("coverage_summary") or []
    if cov:
        out += ["", _table(["Requirement", "Status", "Tests passed", "Functional coverage", "Mutation"],
                           [[c.get("req_id"), c.get("status"), f"{c.get('tests_passed')}/{c.get('tests_total')}",
                             "–" if c.get("functional_coverage") is None else f"{c['functional_coverage']}%", c.get("mutation_score")] for c in cov])]
    nv = rep.get("not_verified") or []
    if nv:
        out += ["", "Not verified:", "", *(f"- {x}" for x in nv)]
    return out


CODE_RENDER = {"test_inventory": _inventory, "results": _results, "coverage": _coverage}


def render(engine) -> Path | None:
    """docs/dv_spec.md: the template's sections in order — the written ones from the DV spec, the code ones (test inventory, results,
    coverage) from the test plan, the simulation and the sign-off. `<!-- section: id -->` markers as in spec/spec.md. Called by dvspec,
    testplan, simulate and signoff."""
    p = engine.project
    dv = artifacts.read(p, DV_SPEC) or {}
    if not dv.get("groups"):
        return None
    spec = artifacts.read(p, "structured_spec.json") or {}
    _rules, outline = template_doc(p)
    title = {s["id"]: s["title"] for s in outline}
    order = list(dv.get("template") or [s["id"] for s in outline])
    order += [k for k in CODE_SECTIONS if k not in order]  # (a template without them: at the end)
    md = dv.get("metadata") or {}
    out = [f"# {md.get('ip_name') or 'DUT'} — Design Verification Specification", "",
           _table(["Item", "Value"], [["Status", "approved " + str(md.get("gate_dvspec_at") or "") if md.get("gate_dvspec_approved") else "draft (not reviewed)"],
                                      ["Spec", ", ".join(p.rel(x) for x in p.spec_documents()) or "–"],
                                      ["Requirements", len(spec.get("requirements") or [])]]),
           "", "*The sections " + ", ".join(f"“{CODE_SECTIONS[k]}”" for k in CODE_SECTIONS) + " are written by code from the test plan, the "
           "simulation and the sign-off; nothing in them is entered by hand.*"]
    n = 0
    for sid in order:
        if sid in CODE_RENDER:
            n += 1
            body = CODE_RENDER[sid](engine, dv, n)
        else:
            text = (dv.get("sections") or {}).get(sid)
            if not text:
                continue
            n += 1
            body = [*framework_part(engine, n), ""] if sid in CODE_PARTS else []
            body.append(clean_body(text))
        out += ["", f"<!-- section: {sid} -->", f"## {n}. {title.get(sid) or CODE_SECTIONS.get(sid, sid)}", "", *body]
    path = p.docs_dir / DOC
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "\n".join(out) + "\n"
    if not path.is_file() or path.read_text(errors="replace") != text:
        path.write_text(text)
    return path


# -- review section by section (the TUI's Sections tab; as spec/spec.md's) ----------------------------------------------------------------


def _hash(body: str) -> str:
    import hashlib

    return hashlib.sha256(" ".join(body.split()).encode()).hexdigest()


def section_states(engine) -> list[dict]:
    """Each section of the template, in order: {id, n, title, code, written, body, guidance, reviewed, edited, pending: [change requests]}.
    Reviewed = marked at its current text (a section the LLM or you change shows as not reviewed again); code sections are never reviewed."""
    p = engine.project
    dv = artifacts.read(p, DV_SPEC) or {}
    _rules, outline = template_doc(p)
    secs = dv.get("sections") or {}
    track = engine.state.sections.get("dvspec", {})
    fb = engine.state.feedback.get("dvspec", [])
    out = []
    for n, s in enumerate(outline, 1):
        body = secs.get(s["id"]) or ""
        entry = track.get(s["id"], {})
        prefix = f"in section '{s['title'].lower()}':"
        out.append({**s, "n": n, "written": bool(body.strip()) or s["code"], "body": body,
                    "reviewed": bool(body) and entry.get("reviewed") == _hash(body),
                    "edited": bool(body) and entry.get("edited") == _hash(body),
                    "pending": [f.split(":", 1)[1].strip() for f in fb if f.lower().startswith(prefix)]})
    return out


def mark_reviewed(engine, sid: str | None = None, reviewed: bool = True) -> int:
    """Mark one written section (or all of them) reviewed at its current text; returns how many."""
    secs = (artifacts.read(engine.project, DV_SPEC) or {}).get("sections") or {}
    track = engine.state.sections.setdefault("dvspec", {})
    n = 0
    for k, body in secs.items():
        if (sid is None or k == sid) and body:
            track.setdefault(k, {})["reviewed"] = _hash(body) if reviewed else None
            n += 1
    engine.save()
    return n


def set_section(engine, sid: str, body: str) -> None:
    """Your own text for a written section (Enter on the Sections tab): kept in dv_spec.json, the document re-rendered; it shows as edited."""
    d = artifacts.read(engine.project, DV_SPEC) or {}
    if not d.get("groups"):
        raise ValueError("no DV spec yet — run dvspec first")
    if sid in CODE_SECTIONS:
        raise ValueError(f"section `{sid}` is written by code")
    engine.project.backup([artifacts.path(engine.project, DV_SPEC)])
    d.setdefault("sections", {})[sid] = body.strip()
    artifacts.write(engine.project, DV_SPEC, d, check=False)
    engine.state.sections.setdefault("dvspec", {}).setdefault(sid, {})["edited"] = _hash(body.strip())
    engine.save()
    render(engine)


# -- the template, edited from the Sections tab (as the spec's: spec/dv_template.yaml, the project's own copy) -------------------------


def ensure_template(project) -> Path:
    """The project's own template (a copy of the built-in one the first time)."""
    mine = project.spec_dir / USER_TEMPLATE
    if not mine.is_file():
        mine.parent.mkdir(parents=True, exist_ok=True)
        mine.write_text(TEMPLATE.read_text())
    return mine


def _edit_template(project, change) -> str:
    path = ensure_template(project)
    data = yaml.safe_load(path.read_text()) or {}
    secs = [s for s in data.get("sections") or [] if isinstance(s, dict) and s.get("id")]
    msg = change(secs)
    data["sections"] = secs
    path.write_text("# The DV spec template of this project (flows/dv/dvspec/template.yaml has the comments). One section per writer call, in order;\n"
                    "# test_inventory, results and coverage are written by code.\n" + yaml.safe_dump(data, sort_keys=False, width=140, allow_unicode=True))
    return msg


def add_section(project, title: str, guidance: str = "", after: str | None = None) -> str:
    import re

    sid = re.sub(r"[^a-z0-9]+", "_", title.lower()).strip("_") or "section"
    sid = sid if sid[0].isalpha() else f"s_{sid}"

    def change(secs: list[dict]) -> str:
        if sid in {s["id"] for s in secs}:
            raise ValueError(f"the DV spec template already has a section `{sid}`")
        pos = next((i + 1 for i, s in enumerate(secs) if s["id"] == after), len(secs))
        secs.insert(pos, {"id": sid, "title": title, "guidance": guidance})
        return f"DV spec template: added section '{title}' (written on the next run)"
    return _edit_template(project, change)


def remove_section(project, sid: str) -> str:
    def change(secs: list[dict]) -> str:
        if sid not in {s["id"] for s in secs}:
            raise ValueError(f"no section `{sid}` in the DV spec template")
        secs[:] = [s for s in secs if s["id"] != sid]
        return f"DV spec template: removed section `{sid}`"
    return _edit_template(project, change)


def move_section(project, sid: str, delta: int) -> str:
    def change(secs: list[dict]) -> str:
        i = next((k for k, s in enumerate(secs) if s["id"] == sid), None)
        if i is None:
            raise ValueError(f"no section `{sid}` in the DV spec template")
        j = max(0, min(len(secs) - 1, i + delta))
        secs.insert(j, secs.pop(i))
        return f"DV spec template: moved `{sid}` to position {j + 1}"
    return _edit_template(project, change)


def set_guidance(project, sid: str, guidance: str) -> str:
    def change(secs: list[dict]) -> str:
        s = next((s for s in secs if s["id"] == sid), None)
        if s is None:
            raise ValueError(f"no section `{sid}` in the DV spec template")
        s["guidance"] = guidance
        return f"DV spec template: new guidance for `{sid}` (the section is updated on the next run)"
    return _edit_template(project, change)


def refresh(engine) -> None:
    """Re-render docs/dv_spec.md after a later step (never fails that step)."""
    try:
        render(engine)
    except Exception as exc:  # noqa: BLE001 - the document is a view: a step's result never depends on it
        try:
            engine.bus.emit("warning", None, message=f"docs/{DOC} not updated: {exc}")
        except Exception:  # noqa: BLE001
            pass
