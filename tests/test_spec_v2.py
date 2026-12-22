"""Template v2: the HAS (spec/has.md, step `spec`) and one HDD per IP (spec/hdd_<ip>.md, step `hdd`), numbered from 0."""

from pathlib import Path

import anyio
import pytest

from q3tui.core.ops import Ops
from q3tui.core.project import Project
from q3tui.llm import runtime
from q3tui.pipeline.engine import Engine
from q3tui.steps.spec import document, files
from q3tui.steps.spec.sections import current_sections
from q3tui.steps.spec.template import SpecTemplate, describe, load_template
from tests.fakes import FakeLLM


def v2(name: str = "v2") -> SpecTemplate:
    return load_template(Path("/nonexistent"), name)[0]


def test_v2_has_and_hdd_templates():
    has, hdd = v2(), v2("v2_hdd")
    assert [d.file for d in has.documents] == ["has.md"] and len(has.sections) == 9      # HAS §0-§8
    assert len(hdd.sections) == 11 and hdd.sections[0].id == "hdd_control" and hdd.sections[-1].id == "signoff"  # HDD §0-§10
    by = has.by_id()
    assert "spec/csr/<ip>.json" in by["memory_map"].guidance and "Base address | End address" in by["memory_map"].guidance
    assert "From IP | From port | To IP | To port | Width" in by["interfaces"].guidance          # what the code checks read
    assert "REQ-<AREA>-<NNN>" in by["integration"].guidance and "Owner" in by["integration"].guidance and "C1" in by["overview"].guidance
    assert [f.name for f in by["system_context"].fields] == ["IPs with their own HDD", "On-chip bus standard"]          # what `hdd` reads
    assert "e.g. m_riscv_cpu" not in by["system_context"].fields[0].guidance                   # (the live run copied the example)
    assert has.diagrams == hdd.diagrams == "elk" and [f.name for f in by["has_control"].fields][:1] == ["Document ID"]
    assert "Port | Direction | Width" in hdd.by_id()["internal_interfaces"].guidance
    text = describe(has)
    assert "0. id=has_control" in text and "8. id=integration" in text and "numbered from 0" in text
    assert "10. id=signoff" in describe(hdd)


def two_docs() -> SpecTemplate:
    """The HAS and an HDD as one template of two documents (the mechanism: `documents` + `document`)."""
    data = v2().model_dump()
    data["documents"].append({"id": "hdd", "file": "hdd.md", "title": "Hardware Detailed Design (HDD)", "number_from": 0})
    hdd = [dict(s, document="") for s in v2("v2_hdd").model_dump()["sections"]]
    hdd[0]["document"] = "hdd"
    data["sections"] += hdd
    return SpecTemplate.model_validate(data)


def test_sections_must_stay_document_by_document():
    data = two_docs().model_dump()
    data["sections"].append({**data["sections"][0], "id": "late_has", "document": "has"})
    with pytest.raises(ValueError, match="document by document"):
        SpecTemplate.model_validate(data)
    data["sections"][-1]["document"] = ""  # (no document: the one of the section before it)
    assert SpecTemplate.model_validate(data).section_documents()["late_has"] == "hdd"


def _text(t: SpecTemplate, fields: dict | None = None) -> str:
    draft = document.SpecDraft(top_module="m_soc", title="SoC", questions=[],
                               sections=[document.SectionOut(id=s.id, title=s.title, content=f"text of {s.id}",
                                                             fields=[document.FieldValue(name=f.name, value=(fields or {}).get(f.name, "x"))
                                                                     for f in s.fields])
                                         for s in t.sections])
    return document.render(draft)


def test_the_spec_is_split_into_its_files_and_read_back_as_one(tmp_path):
    t = two_docs()
    written = files.write(tmp_path, t, _text(t))
    assert [p.name for p in written] == ["has.md", "hdd.md"]
    has, hdd = (tmp_path / "has.md").read_text(), (tmp_path / "hdd.md").read_text()
    assert has.startswith("# SoC — Hardware Architecture Specification (HAS)") and "Top module: `m_soc`" in hdd
    assert "## 0. Document Control\n" in has and "## 8. Integration Guidelines" in has and "signoff" not in has
    assert "## 0. Document Control, Traceability" in hdd and "## 10. Signoff Checklist" in hdd
    joined = files.read(tmp_path, t)
    assert joined.startswith("# SoC\n") and [s[0] for s in document.parse_sections(joined)] == [s.id for s in t.sections]
    assert files.write(tmp_path, t, joined) == []  # unchanged: nothing rewritten
    # an extra section stays in the document of the section before it
    files.write(tmp_path, t, document.upsert_section(joined, "notes", "Notes", "n", [s.id for s in t.sections]))
    assert "## 11. Notes" in (tmp_path / "hdd.md").read_text()
    # one document: numbered from its number_from too, the title carries its name
    files.write(tmp_path / "one", v2(), _text(v2()))
    assert "## 0. Document Control" in (tmp_path / "one" / "has.md").read_text()


def test_a_template_without_documents_keeps_spec_md(tmp_path):
    assert files.paths(tmp_path, None) == [tmp_path / "spec.md"]
    files.write(tmp_path, None, "# T\n")
    assert files.read(tmp_path, None) == "# T\n"


FLOW = """name: v
steps:
  - {id: spec, kind: spec, gate: human, options: {template: v2}}
"""


@pytest.fixture
def llm(monkeypatch):
    fake = FakeLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    return fake


def _project(tmp_path, flow: str = FLOW) -> Engine:
    (tmp_path / "flows").mkdir()
    (tmp_path / "flows" / "v.yaml").write_text(flow)
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: v}\nspec: {self_review: false}\n")
    engine = Engine(Project.open(tmp_path))
    engine.import_intent("a SoC with a CPU and an NPU")
    return engine


def test_the_spec_step_writes_the_has(tmp_path, llm):
    engine = _project(tmp_path)
    assert engine.spec_template() == "v2"
    llm.spec_outputs = [document.parse_reply(_text(v2()))[0].model_dump()]
    anyio.run(lambda: engine.run(only="spec"))
    assert [c.name for c in llm.calls] == ["spec_write"]
    spec_dir = tmp_path / "spec"
    assert (spec_dir / "has.md").is_file() and not (spec_dir / "spec.md").exists()
    assert "## 0. Document Control" in (spec_dir / "has.md").read_text()
    step = engine.by_name["spec"]
    assert step._user_documents(engine) == []  # (the step's own, not "your spec")
    Ops(engine).write_section("debug_dft", "JTAG only")
    assert current_sections(engine)["debug_dft"][1] == "JTAG only" and "JTAG only" in (spec_dir / "has.md").read_text()


# -- the spec as PDF (step `pdf`; the renderer itself is stood in for by tests/conftest.py `_offline_pdf`) ------------------

def test_the_pdf_step_writes_one_pdf_per_spec_document(tmp_path):
    (tmp_path / "q3tui.yaml").write_text("pipeline:\n  flow: spec\n")
    spec = tmp_path / "spec"
    spec.mkdir()
    for name in ("has.md", "hdd.md", "intent.md"):
        (spec / name).write_text(f"# {name}\n")
    engine = Engine(Project.open(tmp_path))
    assert [s.name for s in engine.steps][-1] == "pdf"
    step = engine.by_name["pdf"]
    assert [p.name for p in step.outputs(engine)] == ["has.pdf", "hdd.pdf"]  # (intent.md is not a spec document)
    anyio.run(lambda: engine.run_step(step))
    assert (tmp_path / "docs" / "has.pdf").read_bytes().startswith(b"%PDF")
    assert {v.name: v.status for v in engine.status()}["pdf"] == "done"
    (spec / "has.md").write_text("# has v2\n")
    assert {v.name: v.status for v in engine.status()}["pdf"] == "stale"


def test_the_renderer_unpacks_chromium_with_its_executable_bits_and_reads_puppeteers_version(tmp_path, monkeypatch):
    import stat
    import zipfile

    from q3tui.flows.spec.lib import pdf

    archive = tmp_path / "a.zip"
    with zipfile.ZipFile(archive, "w") as z:
        info = zipfile.ZipInfo("shell/chrome-headless-shell")
        info.external_attr = (stat.S_IFREG | 0o755) << 16
        z.writestr(info, "#!/bin/sh\n")
    pdf._unzip(archive, tmp_path / "out")
    assert (tmp_path / "out" / "shell" / "chrome-headless-shell").stat().st_mode & 0o111
    rev = pdf.home() / "node_modules" / "puppeteer-core" / "lib" / "cjs" / "puppeteer" / "revisions.js"
    rev.parent.mkdir(parents=True)
    rev.write_text("exports.PUPPETEER_REVISIONS = Object.freeze({\n    chrome: '148.0.7778.97',\n    'chrome-headless-shell': '148.0.7778.97',\n});\n")
    assert pdf.chrome_version() == "148.0.7778.97"
    monkeypatch.setenv("Q3TUI_CHROME", "/opt/my/chrome")
    assert pdf.browser() == Path("/opt/my/chrome")

def test_an_update_of_a_section_with_fields_is_not_flagged_for_its_fields_table(tmp_path, llm, monkeypatch):
    """Live run: the update path checked the section body with its fields table (written by code, no caption) and warned."""
    from q3tui.llm.runtime import StageResult
    from q3tui.steps.spec.document import SpecPatch

    (tmp_path / "flows").mkdir()
    (tmp_path / "flows" / "v.yaml").write_text(FLOW)
    (tmp_path / "q3tui.yaml").write_text("pipeline: {flow: v}\nspec: {self_review: false}\n")
    engine = Engine(Project.open(tmp_path))
    engine.import_intent("a DMA engine")
    llm.spec_outputs = [document.parse_reply(_text(v2()))[0].model_dump()]
    anyio.run(lambda: engine.run(only="spec"))

    async def patch(stage, *a, **k):
        return StageResult("ok", SpecPatch(sections=[{"id": "memory_map", "title": "x", "content": "No registers.",
                                                      "fields": [{"name": "CSR workbook file", "value": "csr.xlsx"}]}],
                                           conflicts=[], summary="ok"), 0.01, 1, "s")

    monkeypatch.setattr(runtime, "run_stage", patch)
    engine.request_change("spec", "name the workbook")
    seen = []
    engine.bus.subscribe(lambda e: seen.append(e))
    anyio.run(lambda: engine.run(only="spec"))
    assert "csr.xlsx" in (tmp_path / "spec" / "has.md").read_text()
    assert not [e for e in seen if e.kind == "warning" and "caption" in e.data.get("message", "")]


# -- one HDD per IP (step `hdd`) ---------------------------------------------------------------------------------------

def _soc(tmp_path, llm, ips: str = "m_cpu, `m_npu`"):
    """The spec_v2 flow; the spec step has written a HAS naming `ips` as the IPs with an HDD."""
    (tmp_path / "q3tui.yaml").write_text("pipeline:\n  flow: spec_v2\nspec: {self_review: false}\n")
    engine = Engine(Project.open(tmp_path))
    engine.import_intent("a SoC with a CPU and an NPU")
    llm.spec_outputs = [document.parse_reply(_text(v2(), {"IPs with their own HDD": ips}))[0].model_dump()]
    anyio.run(lambda: engine.run(only="spec"))
    engine.approve("spec", force=True)
    return engine


MAPPED = {"m_cpu": ["1", "2", "3", "4", "5", "8"], "m_npu": ["1", "2", "3", "4", "5", "7", "8"]}  # (HAS sections; 6: none)


def _mapping(unit: str) -> str:
    """HDD §0's HAS → HDD mapping table of the fake HDDs (the test HAS has sections only, no subsections)."""
    rows = "".join(f"| {k} | {k} | what {unit} takes from §{k} |\n" for k in MAPPED.get(unit, ["1", "2", "3", "4", "5", "8"]))
    return f"| HAS part | HDD sections | What this IP takes from it |\n|---|---|---|\n{rows}\n*Table HDD-0-9: HAS → HDD mapping.*"


_OPS = ("| Operation | Trigger | Figure |\n|---|---|---|\n| Start | i_start | Figure HDD-2-1 |\n\n*Table HDD-2-1: Operations.*\n\n"
        '```wavedrom\n{signal: [{name: "i_start", wave: "01.."}]}\n```\n\n*Figure HDD-2-1: start.*')  # (every operation has its timing)


class HddLLM:
    """hdd_write: a well-formed HDD reply for the IP the prompt names; hdd_update: a patch of §0; hdd_review /
    soc_review: `findings` (none by default); csr_spec_map: `maps[unit]` (no registers by default)."""

    def __init__(self):
        self.calls = []
        self.findings: dict[str, list] = {}
        self.maps: dict = {}

    async def __call__(self, stage, *a, **k):
        import re as _re

        from q3tui.flows.rtl.lib.models import CsrMap
        from q3tui.flows.spec_v2.lib.models import Review
        from q3tui.llm.runtime import StageResult
        from q3tui.steps.spec.document import SpecPatch

        self.calls.append(stage)
        if stage.name in ("hdd_review", "soc_review"):
            return StageResult("ok", Review(findings=self.findings.pop(stage.name, [])), 0.01, 1, "s")
        unit = _re.search(r"`(m_\w+)`", stage.prompt).group(1)
        if stage.name.startswith("csr_spec_map"):
            return StageResult("ok", CsrMap.model_validate(self.maps.get(unit, {"has_registers": False})), 0.01, 1, "s")
        if stage.name == "hdd_write":
            t = v2("v2_hdd")
            text = (_text(t, {"Sequential logic": "True"}).replace("# SoC", f"# {unit} — the {unit} IP", 1).replace("text of hdd_control", _mapping(unit), 1)
                    .replace("text of internal_interfaces", _OPS, 1)
                    .replace("text of submodules", f"text of submodules: port o_{unit[2:]}_irq", 1))
            text += "\n<!-- questions -->\n## Open questions\n\n- Q: FIFO depth? | assumed: 8 | blocking: no | kind: design_choice\n"
            return StageResult(text, None, 0.01, 1, "s")
        return StageResult("ok", SpecPatch(sections=[{"id": "hdd_control", "title": "x", "fields": [],
                                                      "content": f"{unit} updated\n\n{_mapping(unit)}"}],
                                           conflicts=[], summary="ok"), 0.01, 1, "s")

    def units(self, name):
        import re as _re

        return sorted(_re.search(r"`(m_\w+)`", c.prompt).group(1) for c in self.calls if c.name == name)


def test_the_hdd_step_writes_one_hdd_per_ip_of_the_has_and_updates_only_what_changed(tmp_path, llm, monkeypatch):
    engine = _soc(tmp_path, llm)
    spec = tmp_path / "spec"
    step = engine.by_name["hdd"]
    assert [s.name for s in engine.steps] == ["spec", "hdd", "csr", "soc_review", "parse", "config", "pdf"] and engine.spec_template() == "v2"
    assert step.units(engine) == ["m_cpu", "m_npu"]
    fake = HddLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    anyio.run(lambda: engine.run(only="hdd"))
    assert fake.units("hdd_write") == ["m_cpu", "m_npu"] and fake.units("hdd_review") == ["m_cpu", "m_npu"]
    npu = (spec / "hdd_m_npu.md").read_text()
    assert "| **Parent HAS version** | x |" in npu  # (set by code from the HAS)
    assert npu.startswith("# m_npu — the m_npu IP — Hardware Detailed Design (HDD)") and "## 0. Document Control, Traceability" in npu
    assert "## 10. Signoff Checklist" in npu and "text of has_control" in fake.calls[0].prompt  # (written from the HAS)
    qs = step.questions_list(engine)
    assert sorted(q.question for q in qs) == ["[m_cpu] FIFO depth?", "[m_npu] FIFO depth?"]
    assert {p.name for p in engine.project.spec_documents()} >= {"has.md", "hdd_m_cpu.md", "hdd_m_npu.md"}  # (parse, pdf read them)
    assert {v.name: v.status for v in engine.status()}["hdd"] == "done"

    # nothing changed: no LLM
    fake.calls.clear()
    anyio.run(lambda: engine.run_step(step))
    assert fake.calls == []

    # a change request for one IP: only that one, as a patch
    from q3tui.steps.common import scoped

    engine.request_change("hdd", scoped("hdd", "m_npu", "deeper FIFO"))
    anyio.run(lambda: engine.run(only="hdd"))
    # (an update is checked by code; the fresh reviewer reads newly written HDDs only: option review: write)
    assert fake.units("hdd_update") == ["m_npu"] and fake.units("hdd_write") == [] and fake.units("hdd_review") == []
    assert "m_npu updated" in (spec / "hdd_m_npu.md").read_text() and "m_npu updated" not in (spec / "hdd_m_cpu.md").read_text()

    # the HAS changed: the IPs whose §0 mapping names the changed part are updated, in the sections mapped to it
    fake.calls.clear()
    Ops(engine).write_section("clock_reset_power", "one 50 MHz clock")
    anyio.run(lambda: engine.run_step(step))
    update = [c for c in fake.calls if c.name == "hdd_update"]
    assert fake.units("hdd_update") == ["m_cpu", "m_npu"] and "one 50 MHz clock" in update[0].prompt
    assert "ties them to HDD section(s) 4" in update[0].prompt
    fake.calls.clear()
    Ops(engine).write_section("debug_dft", "JTAG and a trace port")  # (§7: only m_npu maps it)
    anyio.run(lambda: engine.run_step(step))
    assert fake.units("hdd_update") == ["m_npu"]
    # a part no HDD maps: the IPs its changed lines name
    fake.calls.clear()
    Ops(engine).write_section("security_ras", "m_cpu has a parity check on its caches")
    anyio.run(lambda: engine.run_step(step))
    assert fake.units("hdd_update") == ["m_cpu"]
    # a change of a named thing (a port): the HDD sections that use it, whatever the mapping says
    fake.calls.clear()
    Ops(engine).write_section("security_ras", "o_npu_irq is 2 bits wide")
    anyio.run(lambda: engine.run_step(step))
    update = [c for c in fake.calls if c.name == "hdd_update"]
    assert fake.units("hdd_update") == ["m_npu"] and "ties them to HDD section(s) 3:" in update[0].prompt

    # an IP the HAS no longer names loses its HDD
    fake.calls.clear()
    Ops(engine).write_section("system_context", "one IP now", fields={"IPs with their own HDD": "m_npu"})
    anyio.run(lambda: engine.run_step(step))
    assert not (spec / "hdd_m_cpu.md").exists() and (spec / "hdd_m_npu.md").is_file()
    # the auto gate closed the questions with their defaults after the first run: settled, no longer listed (live run:
    # "48 open questions" were 48 closed ones)
    assert step.questions_list(engine) == [] and engine.open_question_count("hdd") == 0
    assert "[m_npu] FIFO depth?" in [v["question"] for v in engine.state.closed_questions["hdd"].values()]


def test_without_ips_in_the_has_the_hdd_step_does_nothing(tmp_path, llm, monkeypatch):
    engine = _soc(tmp_path, llm, ips="TBD")
    fake = HddLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    anyio.run(lambda: engine.run(only="hdd"))
    assert fake.calls == [] and not list((tmp_path / "spec").glob("hdd_*.md"))


def test_a_state_note_with_a_second_colon_is_a_diagram_problem_and_the_hdd_writer_gets_it_fixed(tmp_path, llm, monkeypatch):
    """Live run: `note right of S_IDLE: reset state. From any state: abort` — Mermaid's parser rejects it, the PDF showed the source."""
    from q3tui.steps.spec import diagrams

    fsm = "stateDiagram-v2\n    [*] --> IDLE\n    IDLE --> RUN: go\n    RUN --> IDLE: done\n    note right of IDLE: reset state. From any state: abort\n"
    assert any("colon" in p for p in diagrams.check_fsm(fsm))
    assert not any("colon" in p for p in diagrams.check_fsm(fsm.replace("From any state: abort", "abort from any state")))

    engine = _soc(tmp_path, llm, ips="m_npu")
    fake = HddLLM()
    original = fake.__call__

    async def with_fsm(stage, *a, **k):
        res = await original(stage, *a, **k)
        if stage.name == "hdd_write":
            res.text = res.text.replace("text of submodules", "| State | Next |\n|---|---|\n| IDLE | RUN |\n| RUN | IDLE |\n\n"
                                        "*Table HDD-3-1: states*\n\n```mermaid\n" + fsm + "```\n\n*Figure HDD-3-1: FSM*")
        return res

    monkeypatch.setattr(runtime, "run_stage", with_fsm)
    anyio.run(lambda: engine.run(only="hdd"))
    names = [c.name for c in fake.calls]
    assert names == ["hdd_write", "hdd_review", "hdd_update"] and "colon" in fake.calls[2].prompt and "found by code checks" in fake.calls[2].prompt


def test_the_hdd_reviewer_s_blocker_and_major_findings_are_fixed_in_one_patch_and_minor_ones_are_warnings(tmp_path, llm, monkeypatch):
    from q3tui.flows.spec_v2.lib.models import Finding

    engine = _soc(tmp_path, llm, ips="m_npu")
    fake = HddLLM()
    fake.findings["hdd_review"] = [Finding(severity="blocker", section="3.1 m_npu_csr", problem="APB back-to-back transfer is lost",
                                           fix="accept SETUP in ST_RESP"),
                                   Finding(severity="minor", section="1.1", problem="wording")]
    monkeypatch.setattr(runtime, "run_stage", fake)
    warnings = []
    engine.bus.subscribe(lambda e: warnings.append(e.data.get("message", "")) if e.kind == "warning" else None)
    anyio.run(lambda: engine.run(only="hdd"))
    assert [c.name for c in fake.calls] == ["hdd_write", "hdd_review", "hdd_update"]
    assert "APB back-to-back transfer is lost" in fake.calls[2].prompt and "wording" not in fake.calls[2].prompt
    assert any("(review, minor)" in w and "wording" in w for w in warnings)


def test_code_checks_find_what_the_hdds_must_agree_on_with_the_has():
    from q3tui.flows.spec_v2.lib import checks

    has = _text(v2(), {"IPs with their own HDD": "m_cpu, m_npu"})
    has = files_put(has, "overview", "Parameters: `PARA_NPU_MACS`.")
    has = files_put(has, "system_context", "| Block | Role |\n|---|---|\n| m_cpu | CPU |\n| m_npu | NPU |\n| m_plic | interrupts |\n")
    has = files_put(has, "interfaces", "| From IP | From port | To IP | To port | Width | Description |\n|---|---|---|---|---|---|\n"
                                       "| m_cpu | o_cpu_arid | m_npu | i_npu_arid | 5 | AXI ID |\n")
    has = files_put(has, "integration", "| ID | Requirement | Source | Applies to | Verification | Owner |\n|---|---|---|---|---|---|\n"
                                        "| REQ-FUNC-001 | x | FEAT-001 | all | sim | m_npu |\n| REQ-FUNC-002 | y | FEAT-001 | all | sim | m_uart |\n")
    hdd = _text(v2("v2_hdd"))
    hdd = files_put(hdd, "internal_interfaces", "| Port | Direction | Width | Clock domain | Reset value | Description |\n|---|---|---|---|---|---|\n"
                                                "| i_npu_arid | input | [3:0] | core | - | ID |\n")
    hdd = files_put(hdd, "submodules", "Uses `PARA_NPU_LANES` and REQ-FUNC-009; see Q3 and the open questions below.")
    probs = "\n".join(checks.unit_problems("m_npu", hdd, has))
    assert "Q3" in probs and "open questions below" in probs
    assert "PARA_NPU_LANES" in probs and "REQ-FUNC-009" in probs
    assert "not traced in §0: REQ-FUNC-001" in probs
    assert "i_npu_arid (width [3:0], HAS §3.5 says 5)" in probs
    soc = "\n".join(checks.soc_problems(has, ["m_cpu", "m_npu"]))
    assert "m_plic" in soc and "REQ-FUNC-002" in soc


def files_put(text: str, sid: str, body: str) -> str:
    """A section's content replaced (its fields kept)."""
    for s, title, b in document.parse_sections(text):
        if s == sid:
            sec = document.section_out(s, title, b)
            return document.upsert_section(text, sid, title, document.section_body(sec.fields, body))
    raise KeyError(sid)


def test_the_csr_step_drafts_one_register_map_per_ip_and_checks_the_has_names(tmp_path, llm, monkeypatch):
    import json

    engine = _soc(tmp_path, llm, ips="m_npu")
    has = files.read(tmp_path / "spec", files.template_of(tmp_path / "spec", "v2"))
    Ops(engine).write_section("memory_map", "| IP | Register | Purpose | Key fields and access |\n|---|---|---|---|\n"
                                            "| m_npu | NPU_CTRL | start | START rwi, MODE rw |\n| m_npu | NPU_STATUS | status | BUSY ro |\n")
    engine.approve("spec", force=True)
    fake = HddLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    anyio.run(lambda: engine.run(only="hdd"))
    reg = lambda name, off: {"name": name, "offset": off, "fields": [{"name": "f", "msb": 0, "lsb": 0, "type": "rw"}]}  # noqa: E731
    fake.maps["m_npu"] = {"registers": [reg("npu_ctrl", 0)]}  # (misses NPU_STATUS: asked again)
    calls = []
    orig = fake.__call__

    async def run(stage, *a, **k):
        calls.append(stage.name)
        if stage.name == "csr_spec_map_fix":
            fake.maps["m_npu"] = {"registers": [reg("npu_ctrl", 0), reg("npu_status", 4)]}
        return await orig(stage, *a, **k)

    monkeypatch.setattr(runtime, "run_stage", run)
    anyio.run(lambda: engine.run(only="csr"))
    assert calls.count("csr_spec_map") == 1 and calls.count("csr_spec_map_fix") == 1
    m = json.loads((tmp_path / "spec" / "csr" / "m_npu.json").read_text())
    assert m["module_name"] == "m_npu_csr" and m["parent"] == "m_npu" and [r["name"] for r in m["registers"]] == ["npu_ctrl", "npu_status"]
    assert len(m["registers"][0]["fields"]) == 2  # (completed with a reserved field)
    calls.clear()
    anyio.run(lambda: engine.run_step(engine.by_name["csr"]))
    assert calls == []  # nothing changed
    # an HDD edit outside its clock / reset (§4) and CSR (§6) sections does not redraw the map (a live run redrew every
    # map after every HDD patch, each with the whole HDD in its prompt)
    hdd = tmp_path / "spec" / "hdd_m_npu.md"
    hdd.write_text(hdd.read_text().replace("text of physical", "text of physical, edited"))
    anyio.run(lambda: engine.run_step(engine.by_name["csr"]))
    assert calls == []
    hdd.write_text(hdd.read_text().replace("text of csr_impl", "text of csr_impl, edited"))
    anyio.run(lambda: engine.run_step(engine.by_name["csr"]))
    assert calls == ["csr_spec_map"] and "text of submodules" not in fake.calls[-1].prompt


def test_soc_review_hands_findings_back_to_the_owning_step_and_runs_again(tmp_path, llm, monkeypatch):
    from q3tui.flows.spec_v2.lib.models import Finding

    engine = _soc(tmp_path, llm, ips="m_npu")
    fake = HddLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    anyio.run(lambda: engine.run(only="hdd"))
    anyio.run(lambda: engine.run(only="csr"))
    fake.findings["soc_review"] = [Finding(severity="blocker", doc="hdd:m_npu", section="4.3", problem="model B, HAS says A", fix="use model A"),
                                   Finding(severity="major", doc="has", section="5.1", problem="NPU window size differs", fix="say 32 MB")]
    fake.calls.clear()
    anyio.run(lambda: engine.run_step(engine.by_name["soc_review"]))
    meta = engine.state.step_meta["soc_review"]
    assert meta["loop"] and meta["rounds"] == 1
    assert any(f.startswith("[hdd:m_npu] From soc_review (blocker): 4.3: model B") for f in engine.state.feedback.get("hdd", []))
    assert any("NPU window size differs" in f for f in engine.state.feedback.get("spec", []))
    report = (tmp_path / "reports" / "soc_review.md").read_text()
    assert "model B, HAS says A" in report and "hdd:m_npu" in report


def test_d2_block_diagrams_wavedrom_lint_and_fsm_transitions_are_checked_by_code():
    from q3tui.steps.spec import diagrams as d

    good = ("direction: right\ndram: DRAM interface {class: io}\nsoc: m_soc_top {\n  cpu: m_riscv_cpu {class: compute}\n"
            "  xbar: m_axi_xbar {class: interconnect}\n  plic: m_plic {class: irq}\n  cpu -> xbar: AXI4 128b\n  xbar -> plic: APB\n"
            "  plic -> cpu: irq\n}\nsoc.xbar -> dram: AXI4 to DRAM\n")
    fig = d.figures("```d2\n" + good + "```\n\n*Figure HAS-2-1: data path*\n")[0]
    assert fig.kind == "block" and d.check_figure(fig) == []
    many = "top: t {\n" + "".join(f"  b{i}: B{i}\n" for i in range(12)) + "".join(f"  b{i} -> b{i + 1}: d\n" for i in range(11)) + "  b11 -> b0: d\n}\n"
    assert any("12 blocks" in p for p in d.check_d2(many))
    dead = good.replace("  plic -> cpu: irq\n", "")
    assert any("dead-end" in p and "soc.plic" in p for p in d.check_d2(dead))
    assert any("D2 keywords" in p for p in d.check_d2(good.replace("soc", "top")))
    assert any("longer than 4 words" in p for p in d.check_d2(good.replace("AXI4 to DRAM", "AXI4 bus to the DRAM controller")))
    clocky = good + "".join(f"clk -> soc.{b}: core clock\n" for b in ("cpu", "xbar", "plic"))
    assert any("clock / reset connections" in p for p in d.check_d2(clocky))
    assert not any("clock / reset" in p for p in d.check_d2(clocky, "Figure 2: clock & reset tree"))

    assert any("repeats `00`" in p for p in d.check_wave('{signal: [{name: "a", wave: "0011"}, {name: "b", wave: "0.1."}]}'))
    assert any("different lengths" in p for p in d.check_wave('{signal: [{name: "a", wave: "0.1"}, {name: "b", wave: "0.1."}]}'))
    assert d.check_wave('{reg: [{bits: 8, name: "x"}]}') == []  # (a bit-field figure)

    fsm = "stateDiagram-v2\n  [*] --> IDLE\n  IDLE --> RUN: go\n  RUN --> IDLE: done\n  HALT --> IDLE: clear\n  IDLE --> HALT: stop\n"
    table = "| State | Encoding | Transition condition | Next state |\n|---|---|---|---|\n| IDLE | 0 | go | RUN |\n| RUN | 1 | done | IDLE |\n| | | err | HALT |\n| HALT | 2 | clear | IDLE |\n"
    probs = d.check_figure(d.figures(table + "\n```mermaid\n" + fsm + "```\n")[0])
    assert any("in the table above but not drawn: run → halt" in p for p in probs)
    assert any("drawn but not in the table above: idle → halt" in p for p in probs)
    big = "stateDiagram-v2\n  [*] --> S0\n" + "".join(f"  S{i} --> S{(i + 1) % 9}: n\n" for i in range(9))
    assert any("9 states" in p for p in d.check_fsm(big))


def test_when_one_ip_fails_the_others_keep_their_hdd_and_questions_and_are_not_written_again(tmp_path, llm, monkeypatch):
    """Live run: the session limit stopped one IP; the IPs that had finished lost their questions."""
    engine = _soc(tmp_path, llm)
    fake = HddLLM()
    original = fake.__call__

    async def failing(stage, *a, **k):
        if stage.name == "hdd_write" and stage.prompt.startswith("Write the HDD of the IP `m_npu`"):
            await anyio.sleep(0.3)  # (m_cpu finishes first)
            raise RuntimeError("session limit")
        return await original(stage, *a, **k)

    monkeypatch.setattr(runtime, "run_stage", failing)
    with pytest.raises(Exception):
        anyio.run(lambda: engine.run_step(engine.by_name["hdd"]))
    step = engine.by_name["hdd"]
    assert [q.question for q in step.questions_list(engine)] == ["[m_cpu] FIFO depth?"]
    fake.calls.clear()
    monkeypatch.setattr(runtime, "run_stage", fake)
    anyio.run(lambda: engine.run(only="hdd"))
    assert fake.units("hdd_write") == ["m_npu"]
    assert sorted(q.question for q in step.questions_list(engine)) == ["[m_cpu] FIFO depth?", "[m_npu] FIFO depth?"]


def test_a_reply_reused_from_an_interrupted_run_has_no_session_so_the_reformat_request_carries_it(tmp_path, llm, monkeypatch):
    """Live run: the reused reply had no session; 'asking again' went to an empty session ('the task never reached me')."""
    from q3tui.llm.runtime import StageResult

    engine = _soc(tmp_path, llm, ips="m_npu")
    fake = HddLLM()
    original = fake.__call__
    first = []

    async def reused(stage, *a, **k):
        if stage.name == "hdd_write" and not first:
            first.append(stage)
            return StageResult("I wrote the HDD.", None, 0.0, 1, None)  # (a checkpoint: no session id)
        return await original(stage, *a, **k)

    monkeypatch.setattr(runtime, "run_stage", reused)
    anyio.run(lambda: engine.run(only="hdd"))
    again = fake.calls[0]
    assert again.name == "hdd_write" and again.resume is None
    assert "<your_reply>\nI wrote the HDD.\n</your_reply>" in again.prompt and "Write the HDD of the IP `m_npu`" in again.prompt
    assert (tmp_path / "spec" / "hdd_m_npu.md").is_file()


def test_the_joined_text_keeps_each_document_s_own_section_numbers(tmp_path):
    """Live run: the joined text numbered from 1, so every reviewer saw '## 2' holding '### 1.1'."""
    t = two_docs()
    text = _text(t)
    files.write(tmp_path, t, text)
    joined = files.read(tmp_path, t)
    heads = [ln for ln in joined.splitlines() if ln.startswith("## ")]
    assert heads[0].startswith("## 0. ") and heads[8].startswith("## 8. ") and heads[9].startswith("## 0. ") and heads[-1].startswith("## 10. ")
    assert files.read(tmp_path, t) == joined and files.write(tmp_path, t, joined) == []  # (round trip: nothing to write)


def test_a_patched_section_with_its_own_id_replaces_the_template_section_it_means(tmp_path, llm, monkeypatch):
    """Live run (Haiku): the patch named §0 `document_control_traceability_and_has_deviations`; it was appended as §11."""
    from q3tui.llm.runtime import StageResult
    from q3tui.steps.spec.document import SpecPatch

    hdd = v2("v2_hdd")
    assert document.template_id_for("document_control_traceability_and_has_deviations",
                                     "Document Control, Traceability and HAS Deviations", hdd) == "hdd_control"
    assert document.template_id_for("x", "0. Document Control, Traceability and HAS Deviations", hdd) == "hdd_control"
    assert document.template_id_for("s_10_signoff", "Signoff", hdd) == "signoff"
    assert document.template_id_for("x", "3. Whatever it is called", hdd) == hdd.sections[3].id
    assert document.template_id_for("appendix_z", "Appendix Z", hdd) is None and not hdd.allow_extra_sections

    engine = _soc(tmp_path, llm, ips="m_npu")
    fake = HddLLM()
    monkeypatch.setattr(runtime, "run_stage", fake)
    anyio.run(lambda: engine.run(only="hdd"))
    from q3tui.steps.common import scoped

    async def patch(stage, *a, **k):
        return StageResult("ok", SpecPatch(sections=[
            {"id": "document_control_traceability_and_has_deviations", "title": "Document Control, Traceability and HAS Deviations",
             "fields": [], "content": "new control"},
            {"id": "appendix_z", "title": "Appendix Z", "fields": [], "content": "stray"}], conflicts=[], summary="ok"), 0.0, 1, "s")

    monkeypatch.setattr(runtime, "run_stage", patch)
    engine.by_name["hdd"].options["review"] = False
    engine.request_change("hdd", scoped("hdd", "m_npu", "rewrite §0"))
    anyio.run(lambda: engine.run(only="hdd"))
    text = (tmp_path / "spec" / "hdd_m_npu.md").read_text()
    heads = [ln for ln in text.splitlines() if ln.startswith("## ")]
    assert len(heads) == 11 and heads[-1].startswith("## 10. ") and "new control" in text and "stray" not in text


def test_settled_decisions_reach_the_hdd_writer_and_a_repeat_is_not_asked_and_a_fix_asks_nothing(tmp_path, llm, monkeypatch):
    from q3tui.flows.spec_v2.lib.models import Finding
    from q3tui.steps.common import Question

    engine = _soc(tmp_path, llm, ips="m_npu")
    engine.state.closed_questions.setdefault("hdd", {})["Q-H9"] = {
        "question": "[m_npu] FIFO depth?", "answer": "8", "how": "default", "blocking": False, "at": "2026-01-01T00:00:00"}
    fake = HddLLM()
    fake.findings["hdd_review"] = [Finding(severity="major", section="3.1", problem="x", fix="y")]
    original = fake.__call__

    async def with_conflict(stage, *a, **k):
        res = await original(stage, *a, **k)
        if stage.name == "hdd_update":  # (the fix patch raises a question: reported, not asked)
            res.output.conflicts = [Question(id="", question="Is the HAS clock right?", blocking=False, default_assumption="yes", kind="spec_gap")]
        return res

    monkeypatch.setattr(runtime, "run_stage", with_conflict)
    warnings = []
    engine.bus.subscribe(lambda e: warnings.append(e.data.get("message", "")) if e.kind == "warning" else None)
    anyio.run(lambda: engine.run_step(engine.by_name["hdd"]))
    write = fake.calls[0]
    assert write.name == "hdd_write" and "Q-H9: [m_npu] FIFO depth? → 8" in write.prompt  # (settled, passed down)
    assert engine.by_name["hdd"].questions_list(engine) == []  # the writer's "FIFO depth?" repeats Q-H9: left out
    assert any("(fix): Is the HAS clock right?" in w for w in warnings)


def test_the_size_check_says_when_a_d2_drawing_would_be_too_small_in_the_pdf(monkeypatch):
    from q3tui.steps.spec import diagrams as d

    monkeypatch.setattr(d, "d2_text_pt", lambda source: 5.3)
    fig = d.figures("```d2\na: A\nb: B\na -> b: x\nb -> a: y\n```\n\n*Figure 1: view*\n")[0]
    assert any("5.3 pt in the PDF" in p for p in d.check_figure(fig))
    seq = "sequenceDiagram\n" + "".join(f"  participant P{i}\n" for i in range(6)) + "  P0->>P1: write the control register with the enable bits\n"
    probs = d.check_sequence(seq)
    assert any("6 participants" in p for p in probs) and any("longer than 6 words" in p for p in probs)
    assert d.check_sequence("sequenceDiagram\n  A->>B: req\n  B-->>A: ack\n") == []


_REAL_D2 = __import__("q3tui.flows.spec.lib.pdf", fromlist=["d2"]).d2()  # (at collection: the tests' Q3TUI_HOME is a temp folder)


@pytest.mark.skipif(not _REAL_D2.is_file(), reason="no D2 binary")
def test_the_d2_size_check_runs_the_real_binary(monkeypatch):
    """Measured by the renderer's own code (its prelude, layout and placement): what the PDF will print."""
    from q3tui.flows.spec.lib import pdf
    from q3tui.steps.spec import diagrams

    monkeypatch.undo()  # (conftest stands the measurement in)
    monkeypatch.setenv("Q3TUI_D2", str(_REAL_D2))
    monkeypatch.setattr(pdf, "home", lambda: _REAL_WAVE.parent.parent)
    diagrams.d2_text_pt.cache_clear()
    pt = diagrams.d2_text_pt("a: A\nb: B\na -> b: x\n")
    assert pt is not None and pt >= diagrams.MIN_TEXT_PT
    wide = "direction: right\n" + "".join(f"n{i}: a rather long block label {i}\n" for i in range(12)) + "".join(
        f"n{i} -> n{i + 1}: carries data\n" for i in range(11))
    assert diagrams.d2_text_pt(wide) < diagrams.MIN_TEXT_PT


def test_a_patched_section_that_carries_the_next_section_does_not_make_a_second_copy_of_it():
    """Live run: an HDD patch's §4 content ended with '<!-- section: memories -->\\n## 5. Memory…': §5 appeared twice."""
    hdd = v2("v2_hdd")
    ts = hdd.by_id()["hdd_clock_reset"]
    sec = document.SectionOut(id="hdd_clock_reset", title=ts.title, fields=[], content=(
        "Clock tree text.\n\n```sv\n## 2 cycle delay in SVA stays\n```\n\n<!-- section: memories -->\n## 5. Memory Subsystem and Macros\n\nN/A"))
    out = document.normalize_section(sec, ts)
    assert out.content.endswith("```") and "## 2 cycle delay in SVA stays" in out.content and "Memory Subsystem" not in out.content


def test_a_has_change_concerns_the_ips_it_names_or_every_ip_when_it_names_none():
    from q3tui.flows.spec_v2.hdd.step import touches

    ips = ["m_uart", "m_gpio"]
    assert touches("m_gpio", ips, "a\nb", "a\nb\nm_gpio has 8 pins")
    assert not touches("m_uart", ips, "a\nb", "a\nb\nm_gpio has 8 pins")
    assert touches("m_uart", ips, "clock 50 MHz", "clock 100 MHz")  # (names no IP: every IP)
    assert not touches("m_uart", ["m_uart", "m_uart_ext"], "x", "x\nm_uart_ext added")  # (whole names only)


def test_a_d2_figure_too_small_in_the_pdf_is_redrawn_as_lettered_views_checked_by_code(monkeypatch):
    from types import SimpleNamespace

    from q3tui.steps.spec import diagrams, figsplit
    from q3tui.steps.spec.figsplit import FigureSplit, FigureView

    big = "soc: top {\n" + "".join(f"  b{i}: B{i}\n" for i in range(12)) + "}\n"
    monkeypatch.setattr(diagrams, "d2_text_pt", lambda src: 5.0 if src.count("\n") > 8 else 9.0)
    monkeypatch.setattr(diagrams, "check_d2", lambda src, cap="": [])
    replies = [[FigureView(source=big, caption="too big still")],  # (one view, still too small: asked again)
               [FigureView(source="a: A\nb: B\na -> b: x", caption="data path"),
                FigureView(source="c: C\nd: D\nc -> d: y", caption="clocks and resets")]]
    calls, events = [], []

    async def llm(stage):
        calls.append(stage)
        return SimpleNamespace(output=FigureSplit(views=replies[len(calls) - 1]), session_id="s1")

    ctx = SimpleNamespace(llm=llm, emit=lambda kind, **d: events.append((kind, d.get("message", ""))))
    text = f"Intro.\n\n```d2\n{big}```\n\n*Figure HDD-1-1: The IP's blocks.*\n\n```d2\nx: X\n```\n\n*Figure HDD-1-2: small.*\n"
    out = anyio.run(figsplit.split_large, ctx, text, "/tmp", "m_x: ")
    assert len(calls) == 2 and calls[1].resume == "s1" and "give 2–4 views" in calls[1].prompt
    assert "*Figure HDD-1-1a: data path*" in out and "*Figure HDD-1-1b: clocks and resets*" in out
    assert "b11" not in out and "*Figure HDD-1-2: small.*" in out and out.startswith("Intro.")
    assert any("split into 2 views" in m for _, m in events)
    # a view of a split figure is not split again (live run: `Figure HDD-1-1a1a1`)
    calls.clear()
    view = f"```d2\n{big}```\n\n*Figure HDD-1-1a: data path*\n"
    assert anyio.run(figsplit.split_large, ctx, view, "/tmp") == view and calls == []
    # nothing too small: no LLM, text unchanged
    calls.clear()
    assert anyio.run(figsplit.split_large, ctx, "```d2\nx: X\n```\n\n*Figure 1: x*\n", "/tmp") .startswith("```d2")
    assert calls == []


def test_the_has_is_cut_into_parts_and_an_hdd_s_mapping_must_name_the_parts_about_its_ip():
    from q3tui.flows.spec_v2.lib import checks

    has = ("# SoC\n\n## 3. Interfaces\n\nintro\n\n### 3.5 IP-to-IP connections\n\n| m_uart | m_dec |\n\n"
           "```text\n### 9.9 not a heading\n```\n\n## 8. Integration\n\n### 8.2 Requirements\n\n| Req | Text |\n|---|---|\n"
           "| REQ-FUNC-001 | m_uart sends | \n| REQ-FUNC-002 | m_gpio reads |\n")
    parts = checks.has_parts(has)
    assert sorted(parts) == ["3", "3.5", "8", "8.2", "REQ-FUNC-001", "REQ-FUNC-002"]
    assert "9.9 not a heading" in parts["3.5"] and "REQ-FUNC-001" not in parts["8.2"]
    hdd = ("<!-- section: hdd_control -->\n## 0. Control\n\n| HAS part | HDD sections | What |\n|---|---|---|\n"
           "| §3 (all) | 2.1, 8 | ports |\n| 9.4 | 3 | x |\n\n| Req ID | Sub-module | HDD section |\n|---|---|---|\n"
           "| REQ-FUNC-001 | m_tx | 3.2.1 |\n")
    m = checks.hdd_mapping(hdd)
    assert m == {"3": {"2.1", "8"}, "9.4": {"3"}, "REQ-FUNC-001": {"3.2"}}
    assert checks.covers(m, "3.5") and not checks.covers(m, "8.2") and checks.mapped_sections(m, "3.5") == {"2.1", "8"}
    probs = checks.mapping_problems("m_uart", hdd, has)
    assert any("does not have: 9.4" in p for p in probs) and not any("name m_uart" in p for p in probs)  # (3.5 via §3)
    gpio = checks.mapping_problems("m_gpio", hdd, has + "\n### 8.3 Pins\n\nm_gpio drives 8 pads\n")
    assert any(p.endswith("): 8.3") and "never cited" in p for p in gpio)  # (not 8.2: REQ rows apart)
    # no table: the citations are the dependencies, and a HAS part naming the IP must be cited
    assert any("never cited" in p for p in checks.mapping_problems("m_uart", "no table", has))
    assert not any("never cited" in p for p in checks.mapping_problems("m_uart", "## 2. Interfaces\n\nuses (HAS §3.5)\n", has))



def test_the_hdd_s_citations_of_the_has_are_dependencies_and_a_wrong_one_is_a_problem():
    from q3tui.flows.spec_v2.lib import checks

    has = ("## 2. Context\n\n### 2.5 Conventions\n\n| Path | Budget |\n|---|---|\n| out | 8 ns |\n\n*Table HAS-2-4: budgets.*\n\n"
           "## 4. Clocks\n\n### 4.2 Resets\n\nrst_n_sys is async\n\n## 8. Integration\n\n### 8.2 Reqs\n\n| REQ-FUNC-001 | x |\n")
    hdd = ("## 0. Control\n\n(HAS §9.9 in §0 is not read here)\n\n## 2. Interfaces\n\n### 2.1 Ports\n\nreset as in (HAS §4.2, §2.5); REQ-FUNC-001\n\n"
           "## 8. Physical\n\nThe read path fits Table HAS-2-4; see HAS section 7.3 and Figure HAS-9-9. PARA_W (HAS §2.5, 13) bits.\n")
    deps, problems = checks.hdd_citations(hdd, has)
    assert deps == {"4.2": {"2.1"}, "2.5": {"2.1", "8"}, "REQ-FUNC-001": {"2.1"}}
    assert problems == ["the text cites HAS parts / ids the HAS does not have: HAS-9-9, §7.3"]
    assert checks.changed_symbols("| i_clk_sys | 50 MHz |", "| i_clk_sys | 100 MHz |") == {"i_clk_sys"}
    assert checks.changed_symbols("clock 50 MHz", "clock 100 MHz") == set()  # (prose: decided by the mapping)


def test_an_update_is_applied_as_exact_edits_and_a_failed_edit_is_asked_again(tmp_path):
    """Edits inside a section are applied by code (old_text once in its section); one that does not apply is asked
    again in the same session with the section's current text; a whole section only when new / rewritten."""
    from q3tui.llm.runtime import Stage, StageResult
    from q3tui.steps.spec.document import SectionEdit, SpecPatch
    from q3tui.steps.spec.patching import run_patch

    ut = load_template(Path("/nonexistent"), "v2_hdd")[0]
    a, b = ut.sections[0], ut.sections[1]
    text = (f"# HDD\n\n<!-- section: {a.id} -->\n## 0. {a.title}\n\nClock is 50 MHz.\nWidth is 8.\n\n"
            f"<!-- section: {b.id} -->\n## 1. {b.title}\n\nWidth is 8.\nDepth is 4.\n")
    asked = []

    class Ctx:
        warnings: list[str] = []

        def emit(self, kind, **kw):
            if kind == "warning":
                self.warnings.append(kw["message"])

        async def llm(self, stage):
            asked.append(stage)
            if len(asked) == 1:
                return StageResult("", SpecPatch(edits=[
                    SectionEdit(section=a.id, old_text="Clock is 50 MHz.", new_text="Clock is 100 MHz."),
                    SectionEdit(section=b.id, old_text="Depth is  4.", new_text="Depth is 16."),  # (not in the text)
                    SectionEdit(section=b.id, old_text="", new_text="Added line."),
                ], conflicts=[], summary="s"), 0.0, 1, "sess")
            return StageResult("", SpecPatch(edits=[SectionEdit(section=b.id, old_text="Depth is 4.", new_text="Depth is 16.")],
                                             conflicts=[], summary="r"), 0.0, 1, "sess")

    ctx = Ctx()
    out, patch, touched = anyio.run(run_patch, ctx, Stage(name="hdd_update", system_prompt="", prompt="p", cwd=tmp_path), text, ut)
    assert "Clock is 100 MHz." in out and "Depth is 16." in out and "Added line." in out
    assert out.count("Width is 8.") == 2  # (the rest verbatim)
    assert touched == [a.id, b.id] and not ctx.warnings
    assert asked[1].resume == "sess" and "not found" in asked[1].prompt and "Depth is 4." in asked[1].prompt
    # an old_text that occurs twice in its section is not guessed
    dup = text.replace("Depth is 4.", "Width is 8.")
    _, _, problems = document.apply_edits(dup, [SectionEdit(section=b.id, old_text="Width is 8.", new_text="x")],
                                          lambda s: s, [s.id for s in ut.sections])
    assert problems and "2 times" in problems[0]


_REAL_WAVE = __import__("q3tui.flows.spec.lib.pdf", fromlist=["home"]).home() / "node_modules" / "wavedrom"


@pytest.mark.skipif(not _REAL_WAVE.is_dir(), reason="the PDF renderer is not installed")
def test_the_wavedrom_size_check_draws_with_the_renderer(monkeypatch):
    """A live run's PDF had a 5.5 pt timing diagram: it is measured when written, as the renderer will place it."""
    from q3tui.flows.spec.lib import pdf
    from q3tui.steps.spec import diagrams

    monkeypatch.undo()
    monkeypatch.setattr(pdf, "home", lambda: _REAL_WAVE.parent.parent)
    diagrams.wave_text_pt.cache_clear()
    short = '{signal: [{name: "clk", wave: "p...."}, {name: "o_tx", wave: "01.0."}]}'
    long = '{signal: [{name: "clk", wave: "p' + "." * 79 + '"}, {name: "o_tx", wave: "0' + "1." * 40 + '"}]}'
    assert diagrams.wave_text_pt(short) >= diagrams.MIN_TEXT_PT
    assert diagrams.wave_text_pt(long) < diagrams.MIN_TEXT_PT
    assert diagrams.check_wave_size(long) and "one per operation" in diagrams.check_wave_size(long)[0]


def test_a_long_timing_diagram_is_split_into_one_diagram_per_operation(monkeypatch):
    from q3tui.llm.runtime import StageResult
    from q3tui.steps.spec import diagrams, figsplit

    monkeypatch.setattr(diagrams, "wave_text_pt", lambda src: 5.5 if "long" in src else 9.0)
    asked = []

    class Ctx:
        def emit(self, kind, **kw):
            pass

        async def llm(self, stage):
            asked.append(stage)
            return StageResult("", figsplit.FigureSplit(views=[
                figsplit.FigureView(source='{signal: [{name: "clk", wave: "p..."}, {name: "o_wr", wave: "010."}]}', caption="Write"),
                figsplit.FigureView(source='{signal: [{name: "clk", wave: "p..."}, {name: "o_rd", wave: "010."}]}', caption="Read"),
            ]), 0.0, 1, "s")

    text = '```wavedrom\n{signal: [{name: "clk", wave: "p"}], long: 1}\n```\n\n*Figure HDD-2-3: Write then read*\n'
    out = anyio.run(figsplit.split_large, Ctx(), text, "/tmp")
    assert asked[0].system_prompt == figsplit.WAVE_SYSTEM and "one per operation" in asked[0].prompt
    assert out.count("```wavedrom") == 2 and "*Figure HDD-2-3a: Write*" in out and "*Figure HDD-2-3b: Read*" in out


def test_a_state_diagram_too_small_is_redrawn_as_one_with_short_labels(monkeypatch):
    """A state machine is never split (its checks need every state in one drawing): it is redrawn once, same label."""
    from q3tui.llm.runtime import StageResult
    from q3tui.steps.spec import diagrams, figsplit

    monkeypatch.setattr(diagrams, "mermaid_text_pt", lambda src: 7.1 if "long" in src else 9.0)
    asked = []

    class Ctx:
        def emit(self, kind, **kw):
            pass

        async def llm(self, stage):
            asked.append(stage)
            return StageResult("", figsplit.FigureSplit(views=[figsplit.FigureView(
                source="stateDiagram-v2\n  [*] --> IDLE\n  IDLE --> BUSY: start\n  BUSY --> IDLE: done", caption="Control FSM")]), 0.0, 1, "s")

    fsm = "stateDiagram-v2\n  [*] --> IDLE\n  IDLE --> BUSY: start when the long enable bit is set\n  BUSY --> IDLE: done"
    out = anyio.run(figsplit.split_large, Ctx(), f"```mermaid\n{fsm}\n```\n\n*Figure HDD-3-1: Control FSM*\n", "/tmp")
    assert asked[0].system_prompt == figsplit.FSM_SYSTEM
    assert "IDLE --> BUSY: start\n" in out and out.count("```mermaid") == 1 and "*Figure HDD-3-1: Control FSM*" in out


_REAL_CHROME = __import__("q3tui.flows.spec.lib.pdf", fromlist=["browser"]).browser()


@pytest.mark.skipif(not (_REAL_CHROME and _REAL_WAVE.is_dir()), reason="no Chromium / renderer installed")
def test_the_mermaid_size_check_draws_in_the_renderers_browser(monkeypatch):
    from q3tui.flows.spec.lib import pdf
    from q3tui.steps.spec import diagrams

    monkeypatch.undo()
    monkeypatch.setattr(pdf, "home", lambda: _REAL_WAVE.parent.parent)
    monkeypatch.setattr(pdf, "browser", lambda: _REAL_CHROME)
    diagrams.mermaid_text_pt.cache_clear()
    pt = diagrams.mermaid_text_pt("stateDiagram-v2\n  [*] --> IDLE\n  IDLE --> BUSY: start\n  BUSY --> IDLE: done\n")
    assert pt is not None and pt >= diagrams.MIN_TEXT_PT


_NETLIST = """top m_periph_top
top.APB <-> m_bus_bridge.APB : APB
m_bus_bridge.APB_timer <-> m_timer.APB : APB
top.i_capture -> m_timer.i_capture
m_timer.o_count -> top.o_count : 16
m_timer.o_irq -> m_irq_ctrl.i_timer_irq
m_irq_ctrl.o_irq -> top.o_irq
"""


def test_a_blocks_netlist_is_checked_by_code():
    """v2 block diagrams are netlists (```blocks): code reads the same grammar the renderer draws and checks it."""
    from q3tui.steps.spec import diagrams

    fig = diagrams.figures(f"```blocks\n{_NETLIST}```\n\n*Figure HAS-2-1: View 1, data path*")[0]
    assert fig.lang == "blocks" and fig.kind == "block"
    spec = "| i_capture | Input |\n| o_count | Output |\n| o_irq | Output |\nThe APB port."
    assert diagrams.check_figure(fig, spec) == []
    top, nets, problems = diagrams.parse_blocks(_NETLIST)
    assert top == "m_periph_top" and len(nets) == 6 and not problems
    assert nets[0] == (("top", "APB"), ("m_bus_bridge", "APB"), "APB", True)
    bad = "m_a.o_x -> m_b.i_y\nm_b.i_y -> m_c.i_z\nnonsense\ntop.i_clk -> m_a.i_clk\ntop.i_rst_n -> m_a.i_rst_n\ntop.i_clk -> m_b.i_clk\n"
    out = " | ".join(diagrams.check_blocks(bad, "View 1, data path", "nothing named here"))
    for want in ("no `top <module>` line", "line 3: `nonsense`", "dead-end block(s) with no way in or no way out: m_c",
                 "both driven and driving: m_b.i_y", "module pin(s) i_clk, i_rst_n are not named", "3 clock / reset connections"):
        assert want in out, want
    assert not [p for p in diagrams.check_blocks(bad, "View 2, clock and reset tree") if "clock / reset connections" in p]
    tree = "top m_x\ntop.i_clk -> m_sync.i_clk\nm_sync.o_rst_n -> m_uart.i_rst_n\n"  # (m_uart only receives: fine in this view)
    assert not [p for p in diagrams.check_blocks(tree, "View 2, clock and reset") if "dead-end" in p]
    assert [p for p in diagrams.check_blocks(tree, "View 1, data path") if "dead-end" in p]
    two = "top m_x\ntop.i_a -> m_a.i_a\ntop.i_b -> m_b.i_b\nm_a.o_irq -> top.o_irq\nm_b.o_irq -> top.o_irq\n"
    assert any("top.o_irq driven by several outputs" in p for p in diagrams.check_blocks(two, "View 1"))


def test_v2_writers_get_the_blocks_rules_instead_of_d2():
    from q3tui.steps.spec import prompts

    has = load_template(Path("/nonexistent"), "v2")[0]
    sysp = prompts.system(prompts.WRITER, has)
    assert "```blocks" in sysp and "```d2" not in sysp and "One operation per diagram" in sysp
    assert "```d2" in prompts.system(prompts.WRITER, has.model_copy(update={"diagrams": "d2"}))


def test_every_operation_of_an_ip_needs_its_own_timing_diagram():
    from q3tui.flows.spec_v2.lib import checks

    wave = '```wavedrom\n{signal: [{name: "clk", wave: "p..."}]}\n```\n\n*Figure HDD-2.3-{n}: {what}*\n'
    hdd = ("<!-- section: internal_interfaces -->\n## 2. Interfaces\n\n### 2.3 Operations\n\n"
           "| Operation | Trigger | Figure |\n|---|---|---|\n| Write | APB write | Figure HDD-2.3-1 |\n| Read | APB read | Figure HDD-2.3-2 |\n"
           "| Error | bad address | Figure HDD-2.3-3 |\n\n*Table HDD-2.3-1: Operations*\n\n"
           + wave.replace("{n}", "1").replace("{what}", "write") + "\n" + wave.replace("{n}", "2").replace("{what}", "read"))
    out = checks.operation_problems(hdd)
    assert out and "Error" in out[0] and "Write" not in out[0]
    assert checks.operation_problems(hdd.replace("| Error | bad address | Figure HDD-2.3-3 |\n", "")) == []
    # (a live run wrote the rows without "Figure", and a split figure is lettered)
    bare = hdd.replace("| Figure HDD-2.3-1 |", "| HDD-2.3-1 |").replace("Figure HDD-2.3-2:", "Figure HDD-2.3-2a:")
    assert checks.operation_problems(bare.replace("| Error | bad address | Figure HDD-2.3-3 |\n", "")) == []
    assert "no table of the IP's operations" in checks.operation_problems("## 2. Interfaces\n\nNo table.")[0]


_REAL_ELK = _REAL_WAVE.parent / "elkjs"


def _render_svg(lang: str, source: str, tmp_path: Path, drawio: bool = False) -> str:
    import subprocess

    from q3tui.flows.spec.lib import pdf

    home = _REAL_WAVE.parent.parent
    pdf._sync(pdf.SCRIPT, home / "render.mjs")
    src = tmp_path / f"f.{lang}"
    src.write_text(source)
    args = ["node", str(home / "render.mjs"), "--svg", lang, str(src)] + ([str(tmp_path / "f.drawio")] if drawio else [])
    return subprocess.run(args, capture_output=True, text=True, cwd=home, timeout=120).stdout


@pytest.mark.skipif(not _REAL_ELK.is_dir(), reason="the PDF renderer (elkjs) is not installed")
def test_a_blocks_netlist_is_drawn_by_elk_with_pins_on_the_border_and_a_drawio_copy(tmp_path):
    import re
    import xml.dom.minidom

    svg = _render_svg("blocks", _NETLIST, tmp_path, drawio=True)
    assert svg.startswith("<svg") and ">m_periph_top</text>" in svg
    frame = re.search(r'<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+" fill="none" stroke="#000" stroke-width="1.6"', svg)
    left, right = float(frame.group(1)), float(frame.group(1)) + float(frame.group(2))
    pins = {m.group(3): float(m.group(1)) + 4 for m in re.finditer(
        r'<rect x="([\d.]+)" y="([\d.]+)" width="8" height="8"[^>]*/>\s*<text[^>]*>([^<]+)</text>', svg)}
    assert set(pins) == {"APB", "i_capture", "o_count", "o_irq"}
    assert all(abs(pins[p] - left) <= 4.5 for p in ("APB", "i_capture")) and all(abs(pins[p] - right) <= 4.5 for p in ("o_count", "o_irq"))
    assert 'stroke-width="3"' in svg and ">16</text>" in svg  # (a bus drawn thick, a 16-bit signal with its width)
    cells = xml.dom.minidom.parse(str(tmp_path / "f.drawio")).getElementsByTagName("mxCell")
    assert any("jumpStyle=arc" in (c.getAttribute("style") or "") for c in cells)
    assert '"error"' in _render_svg("blocks", "top x\nnot a net\n", tmp_path)


@pytest.mark.skipif(not _REAL_WAVE.is_dir(), reason="the PDF renderer is not installed")
def test_timing_diagrams_show_cycle_labels_and_widen_for_long_data_labels(tmp_path):
    import re

    short = '{signal: [{name: "clk", wave: "p..."}, {name: "d", wave: "x=.x", data: ["A"]}]}'
    long = '{signal: [{name: "clk", wave: "p..."}, {name: "d", wave: "x=x.", data: ["UART_RXDATA_HEAD"]}]}'
    s1, s2 = _render_svg("wavedrom", short, tmp_path), _render_svg("wavedrom", long, tmp_path)
    assert ">T0<" in s1 and ">T4<" in s1 and "T40" not in s1  # (4 cycles: T0…T4, no WaveDrom "0" glued to the last)
    width = lambda s: float(re.search(r'<svg[^>]*\swidth="([\d.]+)"', s).group(1))  # noqa: E731
    assert width(s2) > width(s1) * 1.8  # (hscale raised so the label fits its one cycle)


@pytest.mark.skipif(not _REAL_WAVE.is_dir(), reason="the PDF renderer is not installed")
def test_a_register_is_drawn_as_one_bar_with_narrow_field_names_vertical(tmp_path):
    reg = '{reg: [{name: "tx_en", bits: 1, attr: "rw"}, {name: "rx_en", bits: 1, attr: "rw"}, {bits: 30}], config: {bits: 32, lanes: 2}}'
    svg = _render_svg("wavedrom", reg, tmp_path)
    assert svg.count(">31<") == 1 and ">15<" not in svg  # (one lane: bit 31 once, no second lane starting at 15)
    assert 'rotate(-90)' in svg


def test_every_system_level_operation_of_the_has_needs_its_own_sequence_diagram():
    """A live HAS drew only a host write to the UART: §2.2 lists every flow (writes AND reads, inputs reaching software,
    interrupts, refused accesses) and code checks each row names a sequence diagram."""
    from q3tui.flows.spec_v2.lib import checks

    seq = "```mermaid\nsequenceDiagram\n  A->>B: x\n```\n\n*Figure HAS-2-{n}: {what}.*\n"
    has = ("<!-- section: system_context -->\n## 2. System Context\n\n### 2.2 Theory of operation\n\n"
           "| Operation | Initiator → target | Figure |\n|---|---|---|\n| Write GPIO | host → m_gpio | HAS-2-4 |\n"
           "| Read GPIO input | host → m_gpio | Figure HAS-2-5 |\n\n" + seq.replace("{n}", "4").replace("{what}", "write"))
    out = checks.operation_problems(has, has=True)
    assert out and "Read GPIO input" in out[0] and "Write GPIO" not in out[0]
    assert checks.operation_problems(has + "\n" + seq.replace("{n}", "5").replace("{what}", "read"), has=True) == []
    assert "§2.2 has no table" in checks.operation_problems("## 2. System\n\nNo table.", has=True)[0]


def test_an_escaped_pipe_in_a_table_cell_is_not_a_column_break():
    """A live HAS wrote `\\|(STATUS & EN)` in a requirement: its Owner column was read from the wrong cell."""
    from q3tui.flows.spec_v2.lib import checks

    t = "| Req ID | Requirement | Owner |\n|---|---|---|\n| REQ-F-1 | o_irq = \\|(A & B) | m_uart |\n"
    assert checks.find_table(t, "Req ID", "Owner") == [{"Req ID": "REQ-F-1", "Owner": "m_uart"}]


def test_register_details_of_an_hdd_live_only_in_its_csr_and_reset_sections():
    from q3tui.flows.spec_v2.lib import checks

    reg = "| Offset | Register | Access | Reset |\n|---|---|---|---|\n| 0x0 | UART_CTRL | RW | 0x0 |\n"
    ok = f"<!-- section: csr_impl -->\n## 6. CSR\n\n{reg}\n<!-- section: hdd_clock_reset -->\n## 4. Reset\n\n{reg}"
    assert checks.register_problems(ok) == []
    bad = ok + f"\n<!-- section: verification_support -->\n## 9. Verification\n\n{reg}"
    assert "outside §4 / §6 (Verification)" in checks.register_problems(bad)[0]
    ports = "<!-- section: internal_interfaces -->\n## 2. Interfaces\n\n| Port | Direction | Width | Reset value |\n|---|---|---|---|\n| o_x | out | 1 | 0 |\n"
    assert checks.register_problems(ports) == []  # (a port table with a reset column is not a register table)


def test_register_maps_use_only_access_types_the_has_defines_and_hdd_vectors_follow_the_map_order():
    from q3tui.flows.spec_v2.lib import checks

    assert checks.access_problems({"rw", "w1c"}, "access types: RW, RO, W1C") == []
    assert "rwi" in checks.access_problems({"rw", "rwi"}, "access types: RW, RO, W1C")[0]
    regs = {"uart_int_status": ["tx_overflow", "rx_overrun", "tx_empty", "rx_ready"]}
    # (a live run: the vector reversed against the map, each source paired with another source's enable bit)
    bad = "`w_int_status` = {`RX_READY` = ~`i_rx_empty`, `TX_EMPTY` = `i_tx_empty`, `r_rx_overrun`, `r_tx_overflow`}"
    assert "uart_int_status" in checks.field_order_problems(bad, regs)[0]
    good = "`w_int_status` = {r_tx_overflow, r_rx_overrun, …, RX_READY}; replication {8{1'b0}} and {a, b} are other things"
    assert checks.field_order_problems(good, regs) == []


def test_an_hdd_is_as_long_as_its_ip_needs():
    from q3tui.flows.spec_v2.lib import checks

    small = "<!-- section: csr_impl -->\n## 6. CSR\n\nN/A — no registers.\n"
    assert checks.hdd_size_limit(small) == 1950 and checks.hdd_size_limit(small + "```mermaid\nstateDiagram\n```") == 7800
    assert checks.length_problems(small, "") == []
    assert "over the 1950" in checks.length_problems(small + "word " * 2000, "")[0]
    runs_on = "<!-- section: memory -->\n## 5. Memory\n\nN/A — no memory.\n\n" + "padding " * 50
    assert "N/A is one line" in checks.length_problems(runs_on, "")[0]
    sub = "<!-- section: memory -->\n## 5. Memory\n\nNot applicable: 5.1 (none).\n\n### 5.2 B\n\n" + "real " * 50
    assert checks.length_problems(sub, "") == []  # (the N/A subsection listed in its parent, then content: fine)
    has = "| Port | Dir | Width |\n|---|---|---|\n| a | in | 1 |\n| b | in | 1 |\n| c | out | 1 |\n"
    copy = "<!-- section: ports -->\n## 2. Ports\n\n" + has
    assert "copies 3 rows of a HAS table" in checks.length_problems(copy, has)[0]
    na = "<!-- section: x -->\n## 3. X\n\n| Item | Value |\n|---|---|\n| p | N/A |\n| q | — |\n"
    assert "rows are all N/A" in checks.length_problems(na, "")[0]


def test_the_has_decides_the_bus_once_and_every_ip_with_registers_follows_it():
    from q3tui.flows.spec_v2.lib import checks

    bus = "APB4 (AMBA IHI 0024C): PSEL, PENABLE, PWRITE, PADDR, PWDATA, PSTRB, PPROT, PREADY, PRDATA, PSLVERR"
    has = f"<!-- section: system_context -->\n## 2. System\n\n| | |\n|---|---|\n| **On-chip bus standard** | {bus} |\n"
    assert checks.bus_signals(has)[5] == "PSTRB" and checks.soc_bus_problems(has) == []
    assert "On-chip bus standard" in checks.soc_bus_problems(has.replace(bus, "APB"))[0]
    regs = "<!-- section: csr_impl -->\n## 6. CSR\n\nGenerated block.\n"
    ports = "i_psel i_penable i_pwrite i_paddr i_pwdata i_pready o_prdata o_pslverr "
    assert "PSTRB, PPROT" in checks.bus_problems(regs + ports, has)[0]  # (a live run dropped them: APB3)
    assert checks.bus_problems(regs + ports + "i_pstrb i_pprot", has) == []
    assert checks.bus_problems("<!-- section: csr_impl -->\n## 6. CSR\n\nN/A — no registers.\n", has) == []
    seq = lambda v: f"<!-- section: hdd_control -->\n## 0. Control\n\n| | |\n|---|---|\n| **Sequential logic** | {v} |\n"  # noqa: E731
    p = checks.combinational_problems({"m_irq_or": seq("False"), "m_uart": seq("True"), "m_x": seq("12")})
    assert len(p) == 2 and p[0].startswith("m_irq_or is purely combinational") and "not True or False" in p[1]
    assert "(the top module" not in p[0] and "sub-module of the module that instantiates it and drop it" in p[0]


def test_a_field_row_is_found_after_a_line_before_the_table_and_a_missing_one_is_reported_with_the_line_to_write():
    from q3tui.flows.spec_v2.hdd.step import units_of
    from q3tui.flows.spec_v2.lib import checks

    table = "| | |\n|---|---|\n| **Sequential logic** | True |\n"
    hdd = "<!-- section: hdd_control -->\n## 0. Control\n\nTop module: `m_uart` (IP of `m_soc_top`).\n\n" + table
    assert checks.field(hdd, "hdd_control", "Sequential logic") == "True" and checks.combinational_problems({"m_uart": hdd}) == []
    has = "<!-- section: system_context -->\n## 2. System\n\nTop module: `m_top`.\n\n| | |\n|---|---|\n| **IPs with their own HDD** | m_a, `m_b` |\n"
    assert units_of(has) == ["m_a", "m_b"]
    # a wrong value: the raw cell, the row to write; no row: where it looked, the line stated outside the table
    (p,) = checks.combinational_problems({"m_uart": hdd.replace("| True |", "| maybe |")})
    assert "field table of §0 of spec/hdd_m_uart.md" in p and "found 'maybe'" in p and "`| **Sequential logic** | True |`" in p
    (p,) = checks.combinational_problems({"m_uart": hdd.replace(table, "Sequential logic: True\n")})
    assert "found no such row in the section's field table (only the line `Sequential logic: True` outside it)" in p
    (p,) = checks.combinational_problems({"m_uart": hdd.replace(table, "")})
    assert "found no such row in the section's field table;" in p and "`| **Sequential logic** | True |`" in p


def test_an_unreadable_ip_list_or_bus_field_says_where_it_looked_what_it_found_and_the_row_to_write():
    from q3tui.flows.spec_v2.hdd.step import units_of
    from q3tui.flows.spec_v2.lib import checks

    prose = ('field "IPs with their own HDD": m_dma, m_sram\nfield "On-chip bus standard": AXI4-Lite (AMBA IHI 0022H): AWADDR, AWVALID\n')
    has = ("<!-- section: system_context -->\n## 2. System\n\n| Block | Role |\n|---|---|\n| m_dma | DMA |\n| m_sram | SRAM |\n\n" + prose
           + "<!-- section: interfaces -->\n## 3. Interfaces\n\n| From IP | From port | To IP | To port | Width |\n|---|---|---|---|---|\n"
           "| m_dma | o_a | m_sram | i_a | 1 |\n"
           "<!-- section: integration -->\n## 8. Integration\n\n| ID | Requirement | Owner |\n|---|---|---|\n| REQ-FUNC-001 | x | m_dma |\n")
    assert units_of(has) == []
    # the list cannot be read: one problem about it (with the blocks of the §2 table as the row to write); what only follows
    # from it (blocks / requirement owners / connections without an HDD) is not reported
    ip, ops, bus = checks.soc_problems(has, [])  # (`ops`: this small HAS has no operations table)
    assert "§2.2" in ops
    assert "'IPs with their own HDD' names no IP" in ip and "found no such row in the section's field table" in ip
    assert 'only the line `field "IPs with their own HDD": m_dma, m_sram` outside it' in ip
    assert "`| **IPs with their own HDD** | m_dma, m_sram |`" in ip and "no HDD" not in ip
    assert "'On-chip bus standard'" in bus and "found no such row" in bus and "AXI4-Lite" in bus and "`| **On-chip bus standard** | " in bus
    # the row is there but names no IP: its raw value; a readable list brings the follow-on checks back
    tbd = has.replace(prose, "").replace("## 2. System\n\n", "## 2. System\n\n| | |\n|---|---|\n| **IPs with their own HDD** | TBD |\n"
                                                           "| **On-chip bus standard** | APB |\n\n")
    ip, _, bus = checks.soc_problems(tbd, [])
    assert "found 'TBD'" in ip and "found 'APB'" in bus
    assert any("have no HDD" in p for p in checks.soc_problems(has, ["m_other"]))
    assert any("without an HDD" in p for p in checks.soc_problems(has, ["m_other"]))
    # glue the HAS itself specifies (a reset synchronizer, the interrupt OR) is named in its own field: no HDD asked of it
    glue = tbd.replace("| TBD |", "| m_other |\n| **Glue modules without an HDD** | m_dma, m_sram |")
    assert not any("no HDD" in p for p in checks.soc_problems(glue, ["m_other"]))
    assert any("in both fields" in p for p in checks.soc_problems(glue, ["m_other", "m_dma"]))


def test_an_open_has_issue_about_an_ip_appears_in_its_hdd():
    from q3tui.flows.spec_v2.lib import checks

    has = ("<!-- section: integration -->\n## 8. Integration\n\n### 8.2 Requirements\n\n"
           "| ID | Requirement | Owner |\n|---|---|---|\n| REQ-FUNC-005 | consume | m_uart |\n\n### 8.3 Open issues\n\n"
           "| ID | Item | Impact | Decision | Status |\n|---|---|---|---|---|\n"
           "| OI-008 | generator version | breaks REQ-FUNC-005 | lead | Open |\n"
           "| OI-009 | m_uart FIFO depth | area | lead | Closed |\n| OI-010 | m_gpio debounce | fw | lead | Open |\n")
    assert "OI-008" in checks.open_issue_problems("m_uart", "Open issues: None", has)[0]  # (via its REQ; OI-009 closed)
    assert checks.open_issue_problems("m_uart", "| OI-008 | see HAS |", has) == []
    assert "OI-010" in checks.open_issue_problems("m_gpio", "", has)[0]


def test_na_subsections_get_no_heading():
    from q3tui.flows.spec_v2.lib import checks
    doc = ("## 3. Sub-modules\n\n### 3.1 Rx\n\n#### 3.1.1 Role\n\nSamples the line.\n\n#### 3.1.3 Control\n\nN/A.\n\n"
           "#### 3.1.4 Buffers\n\nN/A — no FIFO.\n\n## 5. Memory\n\nN/A — no memories.\n")
    (p,) = checks.na_heading_problems(doc)
    assert "3.1.3, 3.1.4" in p and "5." not in p                   # a whole ## section may stay one N/A line
    fixed = "## 3. Sub-modules\n\nNot applicable: 3.1.3 (no FSM), 3.1.4.\n\n### 3.1 Rx\n\n#### 3.1.1 Role\n\nSamples.\n"
    assert checks.na_heading_problems(fixed) == []


def test_hdds_maps_and_a_review_written_outside_q3tui_are_kept_as_yours(tmp_path, llm):
    engine = _soc(tmp_path, llm)
    status = lambda: {v.name: v.status for v in engine.status()}  # noqa: E731
    assert status()["hdd"] == status()["csr"] == status()["soc_review"] == "pending"
    spec = engine.project.spec_dir
    (spec / "csr").mkdir()
    for u in ("m_cpu", "m_npu"):
        (spec / f"hdd_{u}.md").write_text(f"# {u}\n")
        (spec / "csr" / f"{u}.json").write_text('{"has_registers": false}')
    assert status()["hdd"] == status()["csr"] == "user" and status()["soc_review"] == "pending"
    (spec / "hdd_m_npu.md").unlink()  # one IP without its HDD: the step still has work
    assert status()["hdd"] == "pending"
    engine.project.reports_dir.mkdir(parents=True, exist_ok=True)
    (engine.project.reports_dir / "review.md").write_text("reviewed\n")
    assert status()["soc_review"] == "user"
