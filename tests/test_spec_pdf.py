"""The spec PDF renderer (flows/spec/lib/pdf.py, pdf/scripts/render.mjs + spec.typ): the document tree made of the
Markdown, the install helpers, and (Q3TUI_PDF_REAL=1) a real render with Typst, D2, Mermaid and WaveDrom."""

import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
from pathlib import Path

import anyio
import pytest

from q3tui.core.project import Project
from q3tui.flows.spec.lib import pdf
from q3tui.pipeline.engine import Engine

REAL_HOME = Path(os.environ.get("Q3TUI_PDF_HOME") or "~/.q3tui").expanduser()

DOC = """# Hardware Detailed Design: m_demo (demo IP) — Hardware Detailed Design (HDD)

<!-- section: hdd_control -->
## 0. Document Control

| | |
|---|---|
| **Document ID** | HDD-M_DEMO-001 (draft copy) |
| **IP name** | m_demo |
| **Version** | 0.2 |
| **Status** | D1 |

Traces REQ-FUNC-001; 2 TOPS = 2×10^12 operations per second.<br>Second line.

## 1. Hierarchy

### 1.1 Blocks

```d2
cpu: m_cpu {class: compute}
cpu -> bus: AXI4
```

*Figure HDD-1-1: Data path view.*

| Region | Base address | End address | Size | Target |
|---|---|---|---|---|
| ROM | 0x0000_1000 | 0x0000_FFFF | 60 KB | CPU local |
| DRAM | 0x8000_0000 | 0xFFFF_FFFF | 2 GB | AXI MI0 |

*Table HDD-1-2: Address map.*

| Cycle | IF | ID |
|---|---|---|
| 1 | I1 | |
| 2 | I2 | I1 |

*Table HDD-1-3: Pipeline grid.*

```wavedrom
{signal: [{name: 'i_clk_core', wave: 'p...'}]}
```

- one
- two
"""

CSR = {"has_registers": True, "module_name": "m_demo_csr", "parent": "m_demo", "addr_width": 16, "data_width": 32,
       "registers": [{"name": "ctrl", "offset": 4, "description": "Control",
                      "fields": [{"name": "en", "msb": 0, "lsb": 0, "type": "rw", "reset": 0}, {"name": "mode", "msb": 3, "lsb": 1, "type": "rw", "reset": 2}]}]}


@pytest.fixture
def node_tree(tmp_path):
    """render.mjs --ast with the renderer's packages: the ones installed in the real $Q3TUI_HOME/pdf (else skipped)."""
    modules = REAL_HOME / "pdf" / "node_modules"
    if not shutil.which("node") or not (modules / "markdown-it").is_dir():
        pytest.skip(f"needs Node.js and the PDF renderer's packages in {modules} (one real render installs them)")
    pdf.home().mkdir(parents=True, exist_ok=True)
    (pdf.home() / "node_modules").symlink_to(modules)
    spec = tmp_path / "proj" / "spec"
    (spec / "csr").mkdir(parents=True)
    (spec / "hdd_m_demo.md").write_text(DOC)
    (spec / "csr" / "m_demo.json").write_text(json.dumps(CSR))
    (spec / "csr" / "m_other.json").write_text(json.dumps({**CSR, "module_name": "m_other_csr"}))
    (spec / "has.md").write_text("# m_soc — Hardware Architecture Specification (HAS)\n\n## 0. Control\n\ntext\n")
    return spec


def test_the_document_tree_has_the_cover_fields_chapters_captions_and_generated_figures(node_tree):
    t = pdf.tree(node_tree / "hdd_m_demo.md")
    assert t["title"] == {"name": "m_demo (demo IP)", "kind": "Hardware Detailed Design (HDD)"}  # (the kind once, not twice)
    assert t["meta"] == {"docid": "HDD-M_DEMO-001", "ip": "m_demo", "version": "0.2", "status": "D1"} and t["module"] == "m_demo"
    blocks = t["blocks"]
    heads = [(b["level"], "".join(x if isinstance(x, str) else "" for x in b["c"])) for b in blocks if b["t"] == "h"]
    assert heads[:4] == [(1, "0. Document Control"), (1, "Conventions"), (1, "1. Hierarchy"), (2, "1.1 Blocks")]  # (## is a chapter)
    fields = next(b for b in blocks if b["t"] == "table")
    assert fields["kind"] == "fields" and "widths" not in fields
    para = next(b for b in blocks if b["t"] == "p")
    assert {"t": "sup", "v": "12"} in para["c"] and {"t": "br"} in para["c"]
    d2 = next(b for b in blocks if b["t"] == "diagram" and b["lang"] == "d2")
    assert d2["lang"] == "d2" and d2["caption"] == ["Figure HDD-1-1: Data path view."]  # (the caption joins its figure)
    i = next(k for k, b in enumerate(blocks) if b["t"] == "memmap")
    assert blocks[i - 1]["caption"] == ["Table HDD-1-2: Address map."]
    rows = blocks[i]["rows"]
    assert [r["name"] for r in rows] == ["DRAM", "Reserved", "ROM"]  # (highest address on top, the gap shown)
    assert rows[1]["base"] == "0x0001_0000" and rows[1]["end"] == "0x7FFF_FFFF" and rows[0]["cls"] == "memory"
    grid = next(b for b in blocks if b.get("kind") == "pipeline")
    assert grid["fills"] == [[None, 0, None], [None, 1, 0]]  # (one colour per instruction, the cycle column plain)
    assert any(b["t"] == "list" and len(b["items"]) == 2 for b in blocks)
    # the register appendix: spec/csr/m_demo.json, a summary, then per register its bit fields and field table
    app = [b for b in blocks if b["t"] == "h" and b.get("appendix")]
    assert len(app) == 1 and "spec/csr/m_demo.json" in app[0]["c"][0]
    wave = [b for b in blocks if b["t"] == "diagram" and b["lang"] == "wavedrom"]
    reg = json.loads(wave[-1]["src"])
    assert reg["reg"] == [{"name": "en", "bits": 1, "attr": "rw", "type": 2}, {"name": "mode", "bits": 3, "attr": "rw", "type": 2}, {"bits": 28}]
    fields_of_ctrl = [b for b in blocks if b["t"] == "table" and b["head"][0] == ["Bits"]][0]
    assert fields_of_ctrl["rows"][0][0] == ["3:1"] and fields_of_ctrl["rows"][0][3] == ["0x2"]


def test_the_has_gets_the_register_summary_of_every_ip(node_tree):
    blocks = pdf.tree(node_tree / "has.md")["blocks"]
    summary = [b for b in blocks if b["t"] == "table"][-1]
    assert summary["head"][:2] == [["IP"], ["Module"]] and [r[0] for r in summary["rows"]] == [["m_demo"], ["m_other"]]


def test_wide_tables_get_column_widths_and_long_identifiers_may_break(node_tree):
    md = node_tree / "wide.md"
    md.write_text("# W — X\n\n## 1. A\n\n| ID | Description | Owner |\n|---|---|---|\n| REQ-FUNC-001 | " + "word " * 60 +
                  "| PARA_NPU_SRAM_WINDOW_KB |\n")
    table = next(b for b in pdf.tree(md)["blocks"] if b["t"] == "table")
    w = table["widths"]
    assert len(w) == 3 and w[1] > w[0] and w[1] > w[2] and w[0] >= 12  # (the ID column holds REQ-FUNC-001 on one line)
    assert "​" in table["rows"][0][2][0] and "​" not in table["rows"][0][0][0]


def test_the_renderer_unpacks_tar_archives_with_their_executable_bits(tmp_path):
    exe = tmp_path / "typst"
    exe.write_text("#!/bin/sh\n")
    exe.chmod(0o755)
    archive = tmp_path / "t.tar.xz"
    with tarfile.open(archive, "w:xz") as t:
        t.add(exe, arcname="typst-x/typst")
    pdf._unpack(archive, tmp_path / "out")
    assert (tmp_path / "out" / "typst-x" / "typst").stat().st_mode & stat.S_IXUSR


def test_download_targets_per_platform(monkeypatch):
    for system, machine, typst, d2 in (("Linux", "x86_64", ("x86_64-unknown-linux-musl", "tar.xz"), "linux-amd64"),
                                        ("Darwin", "arm64", ("aarch64-apple-darwin", "tar.xz"), "macos-arm64"),
                                        ("Windows", "AMD64", ("x86_64-pc-windows-msvc", "zip"), "windows-amd64")):
        monkeypatch.setattr(pdf.platform, "system", lambda s=system: s)
        monkeypatch.setattr(pdf.platform, "machine", lambda m=machine: m)
        assert pdf._typst_target() == typst and pdf._d2_target() == d2


def test_install_uses_your_binaries_and_skips_chromium_without_mermaid(tmp_path, monkeypatch):
    pdf.home().mkdir(parents=True)
    (pdf.home() / ".q3tui-pdf").write_text(" ".join(pdf.PACKAGES) + "\n")  # (npm install done)
    monkeypatch.setattr(pdf.shutil, "which", lambda name: f"/usr/bin/{name}" if name == "node" else None)
    monkeypatch.setenv("Q3TUI_TYPST", "/opt/typst")
    monkeypatch.setenv("Q3TUI_D2", "/opt/d2")
    assert pdf.install() == {"typst": Path("/opt/typst"), "d2": Path("/opt/d2"), "chrome": None}


def test_each_document_prints_its_own_register_maps_and_the_pdf_step_reads_them(tmp_path):
    (tmp_path / "q3tui.yaml").write_text("pipeline:\n  flow: spec\n")
    spec = tmp_path / "spec"
    (spec / "csr").mkdir(parents=True)
    for name in ("has.md", "hdd_m_a.md", "hdd_m_b.md", "spec.md"):
        (spec / name).write_text(f"# {name}\n")
    for ip in ("m_a", "m_c"):
        (spec / "csr" / f"{ip}.json").write_text("{}")
    assert [p.name for p in pdf.csr_files(spec / "has.md")] == ["m_a.json", "m_c.json"]
    assert [p.name for p in pdf.csr_files(spec / "hdd_m_a.md")] == ["m_a.json"]
    assert pdf.csr_files(spec / "hdd_m_b.md") == [] and pdf.csr_files(spec / "spec.md") == []
    engine = Engine(Project.open(tmp_path))
    step = engine.by_name["pdf"]
    names = {p.name for p in step.inputs(engine)}
    assert {"m_a.json", "m_c.json", "spec.typ", "render.mjs"} <= names
    anyio.run(lambda: engine.run_step(step))  # (the renderer is stood in for: tests/conftest.py `_offline_pdf`)
    (spec / "csr" / "m_a.json").write_text('{"has_registers": false}')
    assert {v.name: v.status for v in engine.status()}["pdf"] == "stale"  # (a changed register map prints again)


@pytest.mark.skipif(not os.environ.get("Q3TUI_PDF_REAL"), reason="real render: set Q3TUI_PDF_REAL=1 (installs into $Q3TUI_PDF_HOME or ~/.q3tui)")
def test_real_pdf_render(tmp_path):
    """Q3TUI_PDF_REAL=1 uv run pytest tests/test_spec_pdf.py -k real: npm install, Typst, D2, Chromium, every kind of block."""
    spec = tmp_path / "spec"
    (spec / "csr").mkdir(parents=True)
    md = spec / "hdd_m_demo.md"
    md.write_text(DOC + "\n```mermaid\nstateDiagram-v2\n  [*] --> IDLE\n  IDLE --> RUN: start\n  RUN --> IDLE: done\n```\n\n"
                  "*Figure HDD-1-4: FSM.*\n\n```d2\na -> b: {\n```\n\n*Figure HDD-1-5: broken.*\n")
    (spec / "csr" / "m_demo.json").write_text(json.dumps(CSR))
    out = tmp_path / "hdd_m_demo.pdf"
    code = ("import json; from pathlib import Path; from q3tui.flows.spec.lib import pdf; "
            f"print(json.dumps(pdf.render([(Path({str(md)!r}), Path({str(out)!r}))], print)))")
    done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env={**os.environ, "Q3TUI_HOME": str(REAL_HOME)})
    assert done.returncode == 0, done.stderr[-2000:]
    data = out.read_bytes()
    assert data.startswith(b"%PDF") and len(data) > 20_000
    problems = json.loads(done.stdout.strip().splitlines()[-1])
    assert len(problems) == 1 and "Figure HDD-1-5 (d2) does not draw: line 1" in problems[0]  # (only the broken one)


def test_a_conventions_page_with_the_timing_key_goes_before_the_second_chapter(node_tree):
    blocks = pdf.tree(node_tree / "hdd_m_demo.md")["blocks"]
    heads = [(i, "".join(c if isinstance(c, str) else c.get("v", "") for c in b["c"])) for i, b in enumerate(blocks) if b["t"] == "h" and b["level"] == 1]
    assert [h for _, h in heads][:3] == ["0. Document Control", "Conventions", "1. Hierarchy"]
    start, end = heads[1][0], heads[2][0]
    page = blocks[start:end]
    caps = ["".join(x if isinstance(x, str) else "" for x in b.get("caption", [])) for b in page]
    assert "Table C-1: Notation" in caps and "Table C-2: Register field types" in caps  # (the IP has a register map)
    key = next(b for b in page if b["t"] == "diagram")
    assert caps[page.index(key)] == "Figure C-1: Key to timing diagram conventions" and '"head"' not in key["src"]  # (T0…Tn added when drawn)


def test_without_timing_diagrams_or_registers_the_conventions_page_is_the_notation_only(node_tree):
    md = node_tree / "plain.md"
    md.write_text("# x — HDD\n\n## 0. Control\n\ntext\n\n## 1. Body\n\ntext\n")
    blocks = pdf.tree(md)["blocks"]
    assert [b["caption"][0] for b in blocks if b.get("caption")] == ["Table C-1: Notation"]


def _d2_as_drawn(tmp_path, style: str, src: str) -> str:
    f = tmp_path / "f.d2"
    f.write_text(src)
    return subprocess.run(["node", str(pdf.home() / "render.mjs"), "--d2", style, str(f)], capture_output=True, text=True,
                          cwd=pdf.home(), check=True, timeout=60).stdout


def test_the_vendor_style_draws_buses_heavier_and_container_labels_top_left(node_tree, tmp_path):
    pdf.tree(node_tree / "hdd_m_demo.md")  # (copies render.mjs next to its packages)
    src = ("soc: m_top {\n  a: m_dec\n  b: m_uart\n}\nsoc.a -> soc.b: APB 32b\nsoc.b -> irq: interrupt {class: irq-line}\n"
           "x -> y: data[7:0]\nx -> y: AXI4 {style.stroke: red}\n")
    out = _d2_as_drawn(tmp_path, "vendor", src)
    assert "soc.a -> soc.b: APB 32b {style.stroke-width: 3}" in out and "x -> y: data[7:0] {style.stroke-width: 3}" in out
    assert "soc.b -> irq: interrupt {class: irq-line}\n" in out and "x -> y: AXI4 {style.stroke: red}\n" in out  # (styled: kept)
    assert "&leaf: false" in out and "label.near: top-left" in out and "io: {shape: text" in out and '**.style.stroke: "#333333"' in out
    color = _d2_as_drawn(tmp_path, "color", src)
    assert "stroke-width: 3" not in color and "io: {shape: oval" in color
