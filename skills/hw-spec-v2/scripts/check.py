"""Code checks of a hw-spec-v2 project (no LLM): the same checks Q3TUI's spec_v2 flow runs.

    uv run --project <Q3TUI repo> python check.py <project dir>

Reads <project>/spec/has.md, spec/hdd_<ip>.md for every IP the HAS names (field "IPs with their own HDD") and
spec/csr/<ip>.json. Prints one problem per line, grouped by document; exit code 1 when there is any.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from q3tui.flows.rtl.lib.models import CsrMap
from q3tui.flows.spec_v2.lib import checks
from q3tui.steps.spec import diagrams, document


def _hdd_mod():
    import importlib.util

    import q3tui

    path = Path(q3tui.__file__).parent / "flows" / "spec_v2"
    out = {}
    for name in ("hdd", "csr"):
        spec = importlib.util.spec_from_file_location(f"_skill_{name}", path / name / "step.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        out[name] = mod
    return out


def _sections(text: str) -> list[tuple[str, str]]:
    return [(t, document.section_out(sid, t, b).content) for sid, t, b in document.parse_sections(text)]


_FENCE = re.compile(r"^(```|~~~)[^\n]*\n.*?^\1[ \t]*$", re.S | re.M)
_REF = re.compile(r"§(\d+(?:\.\d+)*)|\b(Table|Figure) ((?:HAS|HDD)-\d+-\d+[a-z]?)|\b(REQ-[A-Z0-9]+-\d+)")
_HAS_FIRST = re.compile(r"\b(?:HAS|has\.md)(?: v?[\d.]+)?[\s(]*$")
# next to a citation: the target is an HDD (of some IP), a standard or a ref/ card, not this document
_ELSEWHERE = re.compile(r"(?<!this )\bHDD\b(?!-)|\.md\b|ref/|IEEE|AMBA|RFC|JEDEC|datasheet|specification|standard")


def _prose(text: str) -> str:
    return _FENCE.sub(lambda m: "\n" * m.group(0).count("\n"), text)  # blank, so line numbers stay


def _span(a: str, b: str) -> set[str]:
    """'3.1.3', '3.1.6' -> every number from 3.1.3 to 3.1.6; no b -> just a."""
    head, _, lo = a.rpartition(".")
    hi = int(b.rpartition(".")[2] or lo)
    hi = hi if int(lo) <= hi <= int(lo) + 20 else int(lo)
    return {f"{head}.{i}" if head else str(i) for i in range(int(lo), hi + 1)}


def _defined(text: str) -> set[str]:
    """What a document defines: section numbers (headings, '#### 3.1.3–3.1.6', and the numbers its
    'Not applicable: 4.3 …' / '- 7.3 …: N/A' lines declare), caption labels ('Table HAS-2-4') and REQ ids (table rows)."""
    out: set[str] = set()
    num = r"(\d+(?:\.\d+)*)(?:(?: to |–)(\d+(?:\.\d+)*))?"
    for a, b in re.findall(rf"^#{{1,6}} {num}", text, re.M):
        out |= _span(a, b)
    for line in re.findall(r"^(?:Not applicable.*|[-*] \d.*\bN/A\b.*)$", text, re.M):  # also '- 7.3 DFT: N/A — …'
        for a, b in re.findall(rf"(?<![\w.§-]){num}", line):
            out |= _span(a, b)
    for kind, label in re.findall(r"^\*(Table|Figure) ((?:HAS|HDD)-\d+-\d+[a-z]?):", text, re.M):
        out |= {f"{kind} {label}", f"{kind} {re.sub('[a-z]$', '', label)}"}  # 'Figure HDD-2-7a' also defines 7
    for cell in re.findall(r"^\|([^|]*)\|", text, re.M):
        out.update(re.findall(r"REQ-[A-Z0-9]+-\d+", cell))
    return out


def _scope(doc: str, line: str, m: re.Match, others: list[str], col: str) -> str:
    """Document a citation points into: 'has', 'here', 'either' (HAS or this one), '' when unclear."""
    sec, kind, label, req = m.groups()
    if req or (label or "").startswith("HAS") or (sec and _HAS_FIRST.search(line[: m.start()])):
        return "has"
    if sec and ("HAS" in col or "HDD" in col):  # a table column named 'HAS section' / 'HDD section'
        return "has" if "HAS" in col else "here"
    if kind and doc == "has.md":  # an HDD label in the HAS: which HDD?
        return ""
    near = line[max(0, m.start() - 60) : m.start()] + " " + line[m.end() : m.end() + 30]
    if _ELSEWHERE.search(near) or any(re.search(rf"(?<!\w){re.escape(u)}(?!\w)", near) for u in others):
        return ""
    return "either" if sec and "HAS" in near else "here"  # 'HAS §3.2, §3.5': the 2nd is most likely HAS too


def xref_problems(doc: str, text: str, has: str, others: list[str]) -> list[str]:
    """Citations that point at nothing: a §section, a Table/Figure label or a REQ id the target document lacks.
    `others` = the other IPs (an HDD may cite their HDDs). Unclear targets are skipped, never guessed."""
    text, has = _prose(text), _prose(has)
    defs = {"has.md": _defined(has), doc: _defined(text)}
    found: dict[str, int] = {}
    head, prev = [], ""  # header cells of the table the line is in
    for n, line in enumerate(text.splitlines(), 1):
        head = prev.split("|") if re.fullmatch(r"\|[\s:|-]+", line) else head if line.startswith("|") else []
        prev = line
        for m in _REF.finditer(line):
            col = (head + [""] * 99)[line.count("|", 0, m.start())] if head else ""
            scope = _scope(doc, line, m, others, col)
            sec, kind, label, req = m.groups()
            key = sec or (f"{kind} {label}" if kind else req)
            names = list(dict.fromkeys({"has": ["has.md"], "here": [doc], "either": [doc, "has.md"]}.get(scope, [])))
            if not names or any(key in defs[d] for d in names):
                continue
            cite = ("HAS " if scope == "has" and sec else "") + (f"§{sec}" if sec else key)
            what = f"section {sec}" if sec else f"caption for {key}" if kind else f"row for {key}"
            verb = "has" if len(names) == 1 else "have"
            found.setdefault(f"cites {cite}, but {' and '.join(names)} {verb} no {what}", n)
    return [f"{msg} (first at line {n})" for msg, n in found.items()]

def _flat(s: str) -> str:
    return re.sub(r"\s+", " ", s.replace("**", "").replace("`", "")).strip()


def _rst_bus_template() -> dict[str, str]:
    """RST-BUS-n -> its text in the reference block of reference/protocols/reset_sync.md (flattened)."""
    ref = Path(__file__).resolve().parent.parent / "reference" / "protocols" / "reset_sync.md"
    if not ref.is_file():
        return {}
    text = ref.read_text()
    a, b = text.find("--- copy from here ---"), text.find("--- copy to here ---")
    return _rst_bullets(text[a:b]) if 0 <= a < b else {}


def _rst_bullets(text: str) -> dict[str, str]:
    pat = r"(?:^|\n)[ \t]*[-*] \*{0,2}(RST-BUS-\d)\*{0,2}(.*?)(?=\n[ \t]*[-*] \*{0,2}RST-BUS-|\n[ \t]*\n|\Z)"
    return {m.group(1): _flat(m.group(2)) for m in re.finditer(pat, text, re.S)}


def rst_bus_problems(has: str, template: dict[str, str]) -> list[str]:
    """The RST-BUS block (bus in and across reset) must be in the HAS as the reference gives it, names filled in."""
    prose = _prose(has)
    if "CSR-BUS-1" not in prose or not template:  # the registers (APB4) come from the generator: then the bus is APB
        return []
    if "RST-BUS" not in prose:
        return ["no block RST-BUS: copy the block between the two marker lines of 'Bus behaviour in and across reset' "
                "in reference/protocols/reset_sync.md into §4.2, filling only the names in angle brackets"]
    got, out = _rst_bullets(prose), []
    for label, want in template.items():
        if label not in got:
            out.append(f"{label} missing in the block RST-BUS: write the bullet of the reference block as it is")
            continue
        pieces = [re.escape(x) for x in re.split(r"<[^>]*>", want)]
        if not re.fullmatch(".{1,60}?".join(pieces), got[label]):
            out.append(f"{label} is not the reference text (a word added, dropped or changed): write {label} as it is, "
                       f"only the names in angle brackets filled in: {want}")
    return out


def _tables(text: str) -> list[tuple[int, list[str], list[list[str]]]]:
    """(line, header cells, rows of cells) of every pipe table."""
    out, cur = [], []
    for n, line in enumerate(text.splitlines() + [""], 1):
        if line.startswith("|"):
            cur.append((n, [c.strip() for c in line.strip().strip("|").split("|")]))
        elif cur:
            if len(cur) > 2 and re.fullmatch(r"[\s:|-]+", "|".join(cur[1][1])):
                out.append((cur[0][0], cur[0][1], [c for _, c in cur[2:]]))
            cur = []
    return out


def buffer_table_problems(has: str, names: set[str], has_w1c: bool) -> list[str]:
    """§5.4 buffer service table: every buffer a driver fills or drains names an interrupt cause of the register map."""
    tables = [t for t in _tables(_prose(has)) if t[1] and t[1][0].lower().startswith("buffer")
              and any("interrupt cause" in c.lower() for c in t[1])]
    if not tables:
        return (["§5.4 has no buffer service table: add it as has_template.md describes (Buffer | Driver action | "
                 "Interrupt cause | Enable | Cleared by; one row per FIFO or data register software fills or drains, "
                 "or one 'N/A: <reason>' row)"] if has_w1c else [])
    out = []
    for _, head, rows in tables:
        col = next(i for i, c in enumerate(head) if "interrupt cause" in c.lower())
        for r in rows:
            if len(r) <= col or any(re.match(r"n/a|none\b|[-—]+$", c.lower().strip()) for c in r[:2]):
                continue
            toks = re.findall(r"`([A-Za-z_][\w.]*)`", r[col])
            if not toks:
                out.append(f"buffer service table, row '{r[0]}': names no interrupt cause. Write the status bit as "
                           "`REG.FIELD` of the register map (a buffer software fills or drains has one: TX empty or "
                           "below a level, RX not empty or above a level)")
            elif not any(all(p.lower() in names for p in t.split(".")) for t in toks):
                out.append(f"buffer service table, row '{r[0]}': {', '.join(toks)} is no register or field of the "
                           "register maps. Write the `REG.FIELD` that the map has, or add the field to the map")
    return out


def _selftest() -> None:
    tpl = {"RST-BUS-1": "The decoder holds <clk> and <rst>: it is 0.", "RST-BUS-2": "Only the reset clears it."}
    good = ("- CSR-BUS-1\n- **RST-BUS-1** The decoder holds `clk_apb` and `rst_n_apb`:\n  it is 0.\n"
            "- **RST-BUS-2** Only the reset clears it.\n")
    assert not rst_bus_problems(good, tpl)
    assert not rst_bus_problems("no bus block here", tpl)  # not APB-generated registers
    assert "no block RST-BUS" in rst_bus_problems("CSR-BUS-1 only", tpl)[0]
    miss = rst_bus_problems("CSR-BUS-1\n- **RST-BUS-1** The decoder holds `a` and `b`: it is 0.\n", tpl)
    assert len(miss) == 1 and "RST-BUS-2 missing" in miss[0], miss
    edit = rst_bus_problems(good.replace("only the reset", "the reset").replace("Only", "Also"), tpl)
    assert len(edit) == 1 and "RST-BUS-2 is not the reference text" in edit[0], edit
    names = {"spi_status", "tx_empty", "rx_ne"}
    head = "| Buffer | Driver action | Interrupt cause | Enable | Cleared by |\n|---|---|---|---|---|\n"
    ok = head + "| TX FIFO | fills | `SPI_STATUS.TX_EMPTY` | `SPI_IE.TXE` | w1c |\n"
    assert not buffer_table_problems(ok.replace("SPI_IE.TXE", "x"), names, True)
    assert not buffer_table_problems(head + "| N/A | none | none | | |\n| Timer | none | none | | |\n", names, True)
    assert not buffer_table_problems("nothing", names, False)
    assert "no buffer service table" in buffer_table_problems("nothing", names, True)[0]
    bad = buffer_table_problems(head + "| RX FIFO | drains | polled | | |\n| TX FIFO | fills | `FOO.BAR` | | |\n", names, True)
    assert len(bad) == 2 and "names no interrupt cause" in bad[0] and "no register or field" in bad[1], bad
    print("selftest ok")


def main(root: Path) -> int:
    spec = root / "spec"
    has_path = spec / "has.md"
    if not has_path.is_file():
        print("spec/has.md: missing")
        return 1
    has = has_path.read_text()
    mods = _hdd_mod()
    units = mods["hdd"].units_of(has)
    found: dict[str, list[str]] = {}
    found["has.md"] = [f"{t}: {p}" for t, p in diagrams.check_sections(_sections(has), has)] + checks.soc_problems(has, units)
    found["has.md"] += checks.combinational_problems({u: (spec / f"hdd_{u}.md").read_text() for u in units if (spec / f"hdd_{u}.md").is_file()})
    found["has.md"] += xref_problems("has.md", has, has, [])
    found["has.md"] += rst_bus_problems(has, _rst_bus_template())
    names, has_w1c = set(), False
    for c in sorted((spec / "csr").glob("*.json")):
        try:
            for r in json.loads(c.read_text()).get("registers", []):
                names.add(r["name"].lower())
                for f in r.get("fields", []):
                    names.add(f["name"].lower())
                    has_w1c |= f.get("type") == "w1c"
        except Exception:  # noqa: BLE001 — a bad map is reported below, not here
            pass
    found["has.md"] += buffer_table_problems(has, names, has_w1c)
    if not units:
        found["has.md"].append("the field 'IPs with their own HDD' names no IP")
    for u in units:
        p = spec / f"hdd_{u}.md"
        if not p.is_file():
            found[p.name] = ["missing"]
            continue
        text = p.read_text()
        found[p.name] = [f"{t}: {q}" for t, q in diagrams.check_sections(_sections(text), text)] + checks.unit_problems(u, text, has)
        found[p.name] += xref_problems(p.name, text, has, [x for x in units if x != u])
        c = spec / "csr" / f"{u}.json"
        if not c.is_file():
            found[f"csr/{u}.json"] = ["missing (write {\"has_registers\": false} for an IP without registers)"]
            continue
        try:
            m = CsrMap.model_validate(json.loads(c.read_text()))
        except Exception as exc:  # noqa: BLE001 — reported, not raised
            found[f"csr/{u}.json"] = [f"not a valid register map: {exc}"]
            continue
        found[f"csr/{u}.json"] = mods["csr"].map_problems(m, u, has)
        found[p.name] += checks.field_order_problems(text, checks.field_orders(m))
    bad = 0
    for doc, probs in found.items():
        for p in probs:
            print(f"{doc}: {p}")
            bad += 1
    print(f"{bad} problem(s) in {len(found)} document(s); IPs: {', '.join(units) or 'none'}")
    return 1 if bad else 0


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        sys.exit(_selftest() or 0)
    sys.exit(main(Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()))
