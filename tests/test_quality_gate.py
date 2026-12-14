"""scripts/quality_gate.py (docs/guides/rtl-quality.md): runs outside the flows, reads the RTL, writes reports, changes no RTL."""

import importlib.util
import json
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent


def load_gate():
    spec = importlib.util.spec_from_file_location("quality_gate", ROOT / "scripts" / "quality_gate.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


GOOD = """module m_leaf (
  input  logic       i_clk_core,
  input  logic       i_rst_n_core,
  input  logic       i_en,
  output logic [7:0] o_cnt
);
  always_ff @(posedge i_clk_core or negedge i_rst_n_core) begin : p_ff_cnt
    if (!i_rst_n_core)
      o_cnt <= '0;
    else if (i_en)
      o_cnt <= o_cnt + 8'd1;
  end
endmodule
"""

BAD = """module m_top (
  input  logic       i_clk_core,
  input  logic       i_rst_n_core,
  input  logic       i_en,
  output logic [7:0] o_cnt
);
  logic [7:0] reg_mem [0:3];
  m_leaf u_leaf (.i_clk_core(i_clk_core), .i_rst_n_core(i_rst_n_core), .i_en(i_en), .o_cnt(o_cnt));
endmodule
"""


def project(tmp_path: Path) -> Path:
    rtl = tmp_path / "src" / "rtl"
    rtl.mkdir(parents=True)
    (rtl / "m_leaf.sv").write_text(GOOD)
    (rtl / "m_top.sv").write_text(BAD)
    (rtl / "filelist.f").write_text("src/rtl/m_leaf.sv\nsrc/rtl/m_top.sv\n")
    return tmp_path


def test_quality_gate_reports_rule_findings_and_change_lines_without_tools(tmp_path, monkeypatch):
    gate = load_gate()
    monkeypatch.setattr(gate.shutil, "which", lambda name: None)  # no Verilator / Yosys: those checks are skipped, said so
    proj = project(tmp_path)
    before = {p.name: p.read_text() for p in (proj / "src" / "rtl").iterdir()}
    monkeypatch.setattr(sys, "argv", ["quality_gate.py", str(proj)])
    assert gate.main() == 1  # findings
    data = json.loads((proj / "reports" / "quality_gate.json").read_text())
    assert data["kpi"]["top"] == "m_top" and data["kpi"]["files"] == 2  # the module nothing instantiates
    assert "skipped" in data["kpi"]["lint"] and "skipped" in data["kpi"]["synth"]
    rules = {f["rule"] for f in data["findings"]}
    assert "P31" in rules and all(f["module"] == "m_top" for f in data["findings"])  # [0:3]: TYP-07; m_leaf is clean
    changes = (proj / "reports" / "quality_gate_changes.txt").read_text().splitlines()
    assert len(changes) == 1 and changes[0].startswith("/change rtl [rtl:m_top] ") and "m_top.sv:7 P31" in changes[0]
    assert "| rules | P31 | m_top.sv:7 | m_top |" in (proj / "reports" / "quality_gate.md").read_text()
    assert {p.name: p.read_text() for p in (proj / "src" / "rtl").iterdir()} == before  # nothing edited


def test_quality_gate_clean_design_exits_zero(tmp_path, monkeypatch):
    gate = load_gate()
    monkeypatch.setattr(gate.shutil, "which", lambda name: None)
    rtl = tmp_path / "src" / "rtl"
    rtl.mkdir(parents=True)
    (rtl / "m_leaf.sv").write_text(GOOD)
    monkeypatch.setattr(sys, "argv", ["quality_gate.py", str(tmp_path)])
    assert gate.main() == 0
    assert (tmp_path / "reports" / "quality_gate_changes.txt").read_text() == ""


def test_quality_templates_load():
    """The project rule template uses the rule-file form (`- **ID** text`) with ids the default rules do not have; the gate template is a valid config."""
    from q3tui.core.config import Config

    text = (ROOT / "docs" / "templates" / "rtl_rules.md").read_text()
    ids = [ln.split("**")[1] for ln in text.splitlines() if ln.startswith("- **")]
    assert ids == [f"QLT-{n:02d}" for n in range(1, 11)]
    default = (ROOT / "q3tui" / "flows" / "rtl" / "rtl" / "rules" / "rtl_rule_default.md").read_text()
    assert "QLT-" not in default
    cfg = Config.model_validate(yaml.safe_load((ROOT / "docs" / "templates" / "q3tui.quality.yaml").read_text()))
    assert cfg.pipeline.gate_modes == {"parse": "human", "testplan": "human"}
