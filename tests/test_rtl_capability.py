"""R-093 map checks and R-110 smoke evidence from the software bus."""

import json
from types import SimpleNamespace

import pytest

from q3tui.flows.rtl.lib import capabilities, csr, smoke
from q3tui.flows.rtl.lib.models import CsrMap


def fixture():
    fields = [{"name": "depth", "type": "ro", "reset": 16, "bits": "[7:0]"}]
    return {"capabilities": {"mode": "local", "parameters": {
        "PARA_DEPTH": {"field": "fifo_cap.depth", "default": 16, "options": [16, 32], "unit": "entries"},
    }}, "registers": [{"name": "fifo_cap", "offset": 4, "fields": fields}]}


def test_r093_checks_approved_capability_against_workbook_inputs(tmp_path):
    doc = fixture()
    hds = tmp_path / "hds.md"
    hds.write_text("### 11.3 CSR\n**Capability contract:** [CSR source](csr.json)\n")
    (tmp_path / "csr.json").write_text(json.dumps(doc))
    project = SimpleNamespace(root=tmp_path, spec_documents=lambda: [hds])
    spec = {"parameters": [{"name": "PARA_DEPTH"}]}
    assert capabilities.approved(project, spec) == doc
    with pytest.raises(ValueError, match="missing.*PARA_OTHER"):
        capabilities.approved(project, {"parameters": [*spec["parameters"], {"name": "PARA_OTHER"}]})
    mapping = csr.complete(CsrMap.model_validate({"module_name": "m_fifo_csr", "registers": [
        {"name": "fifo_cap", "offset": 4, "fields": [{"name": "depth", "type": "ro", "reset": 16, "msb": 7, "lsb": 0}]}
    ]}))
    assert capabilities.map_errors(mapping, doc) == []
    mapping.registers[0].offset = 8
    assert "addresses or field positions differ" in capabilities.map_errors(mapping, doc)[0]
    mapping.registers[0].offset = 4
    mapping.registers[0].fields[-1].type = "rw"
    assert "must be RO" in capabilities.map_errors(mapping, doc)[0]


def observed(depth, readback):
    return {"id": f"depth-{depth}", "parameters": {"PARA_DEPTH": depth}, "registers": {
        "0x4": {"before": readback, "write": depth ^ 0xFFFFFFFF, "write_result": "ignored", "after": readback},
    }}


@pytest.mark.parametrize("runs, problem", [
    ([(16, 16), (32, 32)], None),
    ([(16, 16)], "missing capability readback"),
    ([(16, 16), (32, 16)], "read 0x10; expected 0x20"),
])
def test_r110_checks_default_override_and_rejects_stale_readback(tmp_path, runs, problem):
    log = tmp_path / "smoke.log"
    rows = [observed(depth, word) for depth, word in runs]
    log.write_text("".join("CAPABILITY_RUN " + json.dumps(row) + "\n" for row in rows))
    if problem:
        with pytest.raises(ValueError, match=problem):
            capabilities.measured(fixture(), str(log))
    else:
        assert capabilities.measured(fixture(), str(log)) == {"runs": rows}


def test_smoke_cannot_pass_with_a_nonzero_simulation_exit():
    assert smoke.parse_run("SMOKE_RESULT basic PASS", 1, False).status == "fail"
