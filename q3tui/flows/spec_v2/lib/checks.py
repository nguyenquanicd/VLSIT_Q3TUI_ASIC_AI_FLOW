"""Code checks of the spec_v2 documents (no LLM): what the HAS and each IP's HDD must agree on, read from the tables
the templates fix (HAS §3.5 IP-to-IP connections, §1.5 parameters, §8.2 requirements with their Owner, §2 the IP list;
HDD §2.1 port list, §0 traceability), plus question ids that leaked into the text."""

from __future__ import annotations

import hashlib
import re

from q3tui.steps.spec import document

_QID = re.compile(r"(?<![\w-])(Q-?[A-Z]{0,2}\d+)(?![\w-])|\bopen questions? (?:below|above|\d+)", re.I)
_PARA = re.compile(r"(?<![A-Za-z0-9_])PARA_[A-Z0-9_]+")
_REQ = re.compile(r"\bREQ-[A-Z]+-\d+\b")
_MOD = re.compile(r"\bm_[a-z0-9_]+\b")
_FENCE = re.compile(r"^\s*(`{3,}|~{3,})")


def _prose(markdown: str) -> str:
    """The text outside fenced code blocks (diagrams, code)."""
    out, fence = [], ""
    for ln in markdown.splitlines():
        m = _FENCE.match(ln)
        if m and not fence:
            fence = m.group(1)[:3]
            continue
        if fence:
            if ln.strip().startswith(fence):
                fence = ""
            continue
        out.append(ln)
    return "\n".join(out)


_FIG = re.compile(r"\b(?:Figure\s+)?HDD-[\w.-]*\d[a-z]?\b")
_FIG_HAS = re.compile(r"\b(?:Figure\s+)?HAS-[\w.-]*\d[a-z]?\b")


def _cell(c: str) -> str:
    return re.sub(r"[`*]", "", c).strip()


def tables(markdown: str) -> list[tuple[list[str], list[list[str]]]]:
    """Every Markdown table of a text: (header cells, body rows), cells without emphasis / code marks."""
    out, rows = [], []
    for ln in [*_prose(markdown).splitlines(), ""]:
        if ln.lstrip().startswith("|"):
            # (`\|` inside a cell is a literal pipe, e.g. a reduction OR: not a column break)
            rows.append([_cell(c.replace("\0", "|")) for c in ln.strip().strip("|").replace("\\|", "\0").split("|")])
            continue
        if len(rows) >= 2:
            body = [r for r in rows[1:] if not all(re.fullmatch(r":?-{2,}:?", c) or not c for c in r)]
            out.append((rows[0], body))
        rows = []
    return out


def find_table(markdown: str, *cols: str) -> list[dict[str, str]]:
    """The rows (header → cell) of the first table whose header has every column of `cols` (a header cell matches a
    column when it starts with it, case and spaces ignored). [] when there is none."""
    norm = lambda s: re.sub(r"\s+", " ", s).strip().lower()  # noqa: E731
    want = [norm(c) for c in cols]
    for head, body in tables(markdown):
        h = [norm(c) for c in head]
        idx = [next((i for i, c in enumerate(h) if c.startswith(w)), None) for w in want]
        if None not in idx:
            return [{cols[k]: (r[i] if i < len(r) else "") for k, i in enumerate(idx)} for r in body]
    return []


def section(markdown: str, sid: str) -> str:
    for s, title, body in document.parse_sections(markdown):
        if s == sid:
            return body
    return ""


def field_rows(markdown: str) -> list[tuple[str, str, str]]:
    """(section id, field, value) of every row of a document's field tables (`| **field** | value |`). A section's field
    table is its first table: a line before it (an HDD's "Top module: `m_uart` …") does not hide it."""
    out = []
    for sid, title, body in document.parse_sections(markdown):
        lines = body.splitlines()
        at = next((i for i, ln in enumerate(lines) if ln.lstrip().startswith("|")), 0)
        out += [(sid, f.name.strip(), f.value.strip()) for f in document.section_out(sid, title, "\n".join(lines[at:])).fields]
    return out


def field_value(markdown: str, name: str, sid: str = "") -> str | None:
    """The value of the field `name` in section `sid` (any section when empty); None: no such row."""
    return next((v for s, n, v in field_rows(markdown) if (not sid or s == sid) and n.lower() == name.lower()), None)


def field(markdown: str, sid: str, name: str) -> str:
    return field_value(markdown, name, sid) or ""


def _found(markdown: str, sid: str, name: str) -> str:
    """What a field check found for `name` in section `sid`: the raw cell, or why there is no row (and the line that
    states the field outside the field table, when there is one)."""
    value = field_value(markdown, name, sid)
    if value is not None:
        return f"'{value}'" if value else "an empty cell"
    line = next((ln.strip() for ln in section(markdown, sid).splitlines()
                 if re.search(rf"{re.escape(name)}\W*[:|=]", ln, re.I)), "")
    return "no such row in the section's field table" + (f" (only the line `{line[:120]}` outside it)" if line else "")


def has_version(has: str) -> str:
    return field(has, "has_control", "Version")


def has_params(has: str) -> set[str]:
    return set(_PARA.findall(section(has, "overview")))


def has_reqs(has: str) -> dict[str, str]:
    """REQ id → Owner (module name, "SoC" or "") of the HAS §8.2 requirement table."""
    rows = find_table(section(has, "integration"), "ID", "Owner") or find_table(has, "ID", "Owner")
    out = {}
    for r in rows:
        m = _REQ.search(r["ID"])
        if m:
            owner = _MOD.search(r["Owner"])
            out[m.group(0)] = owner.group(0) if owner else r["Owner"].strip()
    if not out:  # no Owner column: every id of the table, no owner
        out = {m: "" for m in _REQ.findall(section(has, "integration"))}
    return out


def has_connections(has: str) -> list[dict[str, str]]:
    return find_table(section(has, "interfaces"), "From IP", "From port", "To IP", "To port", "Width")


def hdd_ports(hdd: str) -> dict[str, tuple[str, str]]:
    """Port → (direction, width) of an HDD's §2.1 port list."""
    rows = find_table(section(hdd, "internal_interfaces") or hdd, "Port", "Direction", "Width")
    return {r["Port"].split()[0]: (r["Direction"].lower(), r["Width"]) for r in rows if r["Port"].strip()}


def _width(w: str) -> str:
    w = re.sub(r"\s+|bits?|`", "", w.lower())
    if m := re.fullmatch(r"\[(\d+):(\d+)\]", w):
        return str(abs(int(m.group(1)) - int(m.group(2))) + 1)
    return w


# -- the HAS → HDD mapping (HDD §0): which HAS parts each HDD depends on, and in which of its sections ----------------

_REQ_ROW = re.compile(r"^\|\s*`?(REQ-[A-Z0-9]+-\d+)`?\s*\|")
_H2 = re.compile(r"^##\s+(\d+)[.\s]")
_H3 = re.compile(r"^###\s+(\d+\.\d+)\b")
MAPPING_COLS = ("HAS part", "HDD section")


def has_parts(has: str) -> dict[str, str]:
    """The HAS split into the parts an HDD maps to: every `### x.y` subsection by its number (the text of a `## x.`
    section before its first subsection is part `x`) and every requirement row of §8.2 by its REQ id → its text (a
    REQ row is not part of its subsection's text: changing one requirement is not a change of all of §8.2)."""
    return _numbered(has, split_reqs=True)


def _numbered(text: str, split_reqs: bool = False) -> dict[str, str]:
    parts: dict[str, list[str]] = {}
    key, fence = None, False
    for ln in text.splitlines():
        if _FENCE.match(ln):
            fence = not fence
        if not fence and (m := _H2.match(ln)):
            key = m.group(1)
        elif not fence and (m := _H3.match(ln)):
            key = m.group(1)
        if key is None:
            continue
        r = _REQ_ROW.match(ln) if split_reqs else None
        parts.setdefault(r.group(1) if r else key, []).append(ln)
    return {k: "\n".join(v).strip() for k, v in parts.items()}


def part_hash(text: str) -> str:
    return hashlib.sha256(re.sub(r"\s+", " ", text).strip().encode()).hexdigest()[:16]


def _part_key(cell: str) -> str | None:
    m = _REQ.search(cell)
    if m:
        return m.group(0)
    m = re.search(r"(\d+)(?:\.(\d+))?", cell)
    return None if not m else m.group(1) + (f".{m.group(2)}" if m.group(2) else "")


def hdd_mapping(hdd: str) -> dict[str, set[str]] | None:
    """HDD §0's HAS → HDD mapping: HAS part (subsection number or REQ id) → the HDD sections built from it; the
    requirement traceability table's rows count too. None: §0 has no mapping table."""
    trace = section(hdd, "hdd_control") or hdd
    rows = find_table(trace, *MAPPING_COLS)
    if not rows:
        return None
    out: dict[str, set[str]] = {}
    for col, table in ((MAPPING_COLS[0], rows), ("Req ID", find_table(trace, "Req ID", "HDD section"))):
        for r in table:
            key = _part_key(r[col])
            if key:
                out.setdefault(key, set()).update(".".join(s.split(".")[:2]) for s in re.findall(r"\d+(?:\.\d+)*", r["HDD section"]))
    return out


# -- dependencies derived by code: the HAS parts an HDD cites, the HAS symbols it uses ---------------------------------

_HAS_ID = re.compile(r"\bHAS-\d+-\d+\b")
_HAS_CITE = re.compile(r"\bHAS\s*((?:(?:§|section\s+|sec\.\s*)?\s*\d+(?:\.\d+)?(?:\s*(?:,|and|/|&)\s*)?)+)", re.I)
_SYMBOL = re.compile(r"\b(?:REQ-[A-Z0-9]+-\d+|HAS-\d+-\d+|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\b")
_CAPTION_ID = re.compile(r"^\*?\s*(?:Table|Figure)\s+(HAS-\d+-\d+)\b")


def has_ids(has: str) -> dict[str, str]:
    """Table / figure id of the HAS (`HAS-2-4`) → the part its caption is in."""
    return {m.group(1): k for k, t in has_parts(has).items() for ln in t.splitlines() if (m := _CAPTION_ID.match(ln.strip()))}


def symbols(text: str, skip: set[str] = frozenset()) -> set[str]:
    """The names a change or a section is about: REQ ids, HAS table / figure ids and identifiers with an underscore
    (ports, parameters, registers, signals), without module names (the IPs: they are what `touches` is about)."""
    return {s for s in _SYMBOL.findall(_prose(text)) if not s.startswith("m_") and s not in skip}


def hdd_citations(hdd: str, has: str) -> tuple[dict[str, set[str]], list[str]]:
    """(HAS part → the HDD sections citing it, problems): a citation is `HAS §3.5` / `(HAS 2.5, 4.1)`, a HAS table or
    figure id (`Table HAS-2-4`: the part of its caption) or a REQ id. Citing a part or id the HAS has not is a problem."""
    parts, ids = has_parts(has), has_ids(has)
    out: dict[str, set[str]] = {}
    bad: set[str] = set()
    for sec, text in _numbered(hdd).items():
        if sec.split(".")[0] == "0":  # (§0's own tables are the mapping and the traceability: read by hdd_mapping)
            continue
        prose = _prose(text)
        # (an item is a citation with `§` / `section` before it or as `x.y`: `(HAS §1.5, 13)` — 13 is a value)
        found = {n for m in _HAS_CITE.finditer(prose)
                 for pre, n in re.findall(r"(§|section\s+|sec\.\s*)?\s*(\d+(?:\.\d+)?)", m.group(1), re.I) if pre or "." in n}
        for n in found:
            if n in parts or n.split(".")[0] in parts:
                out.setdefault(n, set()).add(sec)
            else:
                bad.add(f"§{n}")
        for i in set(_HAS_ID.findall(prose)):
            if i in ids:
                out.setdefault(ids[i], set()).add(sec)
            else:
                bad.add(i)
        for r in set(_REQ.findall(prose)):
            if r in parts:
                out.setdefault(r, set()).add(sec)
    problems = [f"the text cites HAS parts / ids the HAS does not have: {', '.join(sorted(bad)[:8])}"] if bad else []
    return out, problems


def dependencies(hdd: str, has: str) -> dict[str, set[str]]:
    """HAS part → HDD sections: §0's mapping table (the LLM's) united with the citations code finds in the text."""
    deps = {k: set(v) for k, v in (hdd_mapping(hdd) or {}).items()}
    for k, v in hdd_citations(hdd, has)[0].items():
        deps.setdefault(k, set()).update(v)
    return deps


def symbol_use(hdd: str) -> dict[str, set[str]]:
    """HDD section (`x` / `x.y`) → the symbols it uses."""
    return {sec: symbols(text) for sec, text in _numbered(hdd).items()}


def changed_symbols(old: str, new: str) -> set[str]:
    """The symbols on the lines a HAS part's change added or removed."""
    import difflib

    return symbols("\n".join(ln[2:] for ln in difflib.ndiff(old.splitlines(), new.splitlines()) if ln[:2] in ("+ ", "- ")))


def covers(mapping: dict[str, set[str]] | None, key: str) -> bool:
    return bool(mapping) and (key in mapping or key.split(".")[0] in mapping)


def mapped_sections(mapping: dict[str, set[str]], key: str) -> set[str]:
    return mapping.get(key) or mapping.get(key.split(".")[0]) or set()


def mapping_problems(unit: str, hdd: str, has: str) -> list[str]:
    # (the §0 mapping table is optional now: the citations are the dependencies; a table, when there is one, adds to them)
    mapping = hdd_mapping(hdd) or {}
    parts = has_parts(has)
    cited, out = hdd_citations(hdd, has)
    for k, v in cited.items():  # (what the text cites counts as mapped)
        mapping.setdefault(k, set()).update(v)
    unknown = sorted(k for k in mapping if not k.startswith("REQ-") and k not in parts and k.split(".")[0] not in parts)
    if unknown:
        out.append(f"the §0 HAS → HDD mapping names HAS part(s) the HAS does not have: {', '.join(unknown[:8])}")
    word = re.compile(rf"\b{re.escape(unit)}\b")
    missing = sorted((k for k, t in parts.items() if not k.startswith(("REQ-", "0")) and "." in k
                      and word.search(t) and not covers(mapping, k)), key=lambda k: [int(x) for x in k.split(".")])
    if missing:
        out.append(f"HAS part(s) that name {unit} are never cited in this HDD (cite them where they are used, e.g. "
                   f"'(HAS §{missing[0]})'): {', '.join(missing[:10])}")
    return out


_OI = re.compile(r"\bOI-\d+\b")


def open_issue_problems(unit: str, hdd: str, has: str) -> list[str]:
    """An open HAS §8.3 issue that names this IP or a requirement it owns appears in the HDD (a live run's HDDs said
    "Open issues: None" while the HAS kept OI-008, on which two of their requirements depended, open)."""
    owned = {r for r, o in has_reqs(has).items() if o == unit}
    word = re.compile(rf"\b{re.escape(unit)}\b")
    need = []
    for head, body in tables(section(has, "integration")):
        h = [c.strip().lower() for c in head]
        if not h or not h[0].startswith("id") or not any(c.startswith("status") for c in h):
            continue
        st = next(i for i, c in enumerate(h) if c.startswith("status"))
        for r in body:
            m = _OI.match(r[0].strip(" `*")) if r else None
            text = " ".join(r)
            if m and not re.search(r"closed|resolved|done", r[st] if st < len(r) else "", re.I) and (
                    word.search(text) or owned & set(_REQ.findall(text))):
                need.append(m.group(0))
    missing = [o for o in need if not re.search(rf"\b{o}\b", hdd)]
    return [f"§0 open issues lack the open HAS issue(s) {', '.join(missing)} that name {unit} or a requirement it owns: "
            "add a row for each (what it means for this IP)"] if missing else []


def unit_problems(unit: str, hdd: str, has: str) -> list[str]:
    """What code finds wrong in one IP's HDD against the HAS."""
    out: list[str] = []
    prose = _prose(hdd)
    qids = sorted({m.group(0) for m in _QID.finditer(prose)})
    if qids:
        out.append(f"the text refers to question ids / open questions that are not in the document ({', '.join(qids[:6])}): "
                   "state the decision or the OI row of §0 instead")
    params = has_params(has)
    if params:
        new = sorted(set(_PARA.findall(prose)) - params)
        if new:
            out.append(f"parameter(s) {', '.join(new[:6])} are not HAS §1.5 parameters: an IP-local constant is LPARA_<NAME>, "
                       "or the parameter must be added to the HAS (a deviation in §0)")
    reqs = has_reqs(has)
    if reqs:
        unknown = sorted(set(_REQ.findall(prose)) - set(reqs))
        if unknown:
            out.append(f"requirement id(s) {', '.join(unknown[:6])} do not exist in HAS §8.2")
        trace = section(hdd, "hdd_control") or hdd
        owned = sorted(r for r, o in reqs.items() if o == unit and r not in trace)
        if owned:
            out.append(f"requirement(s) owned by {unit} in HAS §8.2 are not traced in §0: {', '.join(owned[:8])}")
    def mod(cell: str) -> str:
        m = _MOD.search(cell)
        return m.group(0) if m else ""

    conns = [c for c in has_connections(has) if unit in (mod(c["From IP"]), mod(c["To IP"]))]
    if conns:
        ports = hdd_ports(hdd)
        if not ports:
            out.append("§2.1 has no port list table (Port | Direction | Width | …) to check against HAS §3.5")
        else:
            bad = []
            for c in conns:
                mine = "From" if mod(c["From IP"]) == unit else "To"
                port = c[f"{mine} port"].split()[0] if c[f"{mine} port"].strip() else ""
                want = "out" if mine == "From" else "in"
                if not port:
                    continue
                if port not in ports:
                    bad.append(f"{port} (missing)")
                elif not ports[port][0].startswith(want):
                    bad.append(f"{port} (direction {ports[port][0]}, HAS §3.5 says {want}put)")
                elif _width(c["Width"]) and _width(ports[port][1]) != _width(c["Width"]):
                    bad.append(f"{port} (width {ports[port][1]}, HAS §3.5 says {c['Width']})")
            if bad:
                out.append(f"the port list (§2.1) differs from the HAS's IP-to-IP connections (§3.5): {'; '.join(bad[:8])}")
    return (out + operation_problems(hdd) + register_problems(hdd) + length_problems(hdd, has) + bus_problems(hdd, has)
            + open_issue_problems(unit, hdd, has) + mapping_problems(unit, hdd, has))


IP_FIELD = "IPs with their own HDD"
BUS_FIELD = "On-chip bus standard"
GLUE_FIELD = "Glue modules without an HDD"  # reset synchronizers, the interrupt OR, an APB decoder: specified in the HAS
SEQ_FIELD = "Sequential logic"


def bus_signals(has: str) -> list[str]:
    """The signals of the HAS field "On-chip bus standard" (the list after its colon)."""
    value = field(has, "system_context", BUS_FIELD)
    return [s.strip(" `.") for s in value.split(":", 1)[1].split(",") if s.strip(" `.")] if ":" in value else []


def bus_problems(hdd: str, has: str) -> list[str]:
    """An IP with registers has every signal of the HAS's on-chip bus standard on its slave port (a live run dropped
    PSTRB / PPROT: an APB4 byte write then clobbered the whole word)."""
    if _NA.match(section(hdd, "csr_impl").strip()):
        return []
    missing = [s for s in bus_signals(has) if not re.search(rf"\b\w*{re.escape(s.lower())}\b", hdd.lower())]
    return [f"the slave / register port lacks {', '.join(missing)} of the HAS's '{BUS_FIELD}' (HAS §2): every IP "
            "follows that standard as it is"] if missing else []


def combinational_problems(hdds: dict[str, str]) -> list[str]:
    """An IP whose HDD says "Sequential logic: False" is not an IP: a purely combinational block (a decoder, an interrupt
    OR) is a sub-module of the module that instantiates it (the top for SoC glue). A live run spent 4.9k words on an OR."""
    out = []
    for u, text in hdds.items():
        v = field(text, "hdd_control", SEQ_FIELD).strip(" `*").lower()
        if v not in ("true", "false"):
            out.append(f"{u}: HDD §0 field '{SEQ_FIELD}' is not True or False — looked in the field table of §0 of "
                       f"spec/hdd_{u}.md, found {_found(text, 'hdd_control', SEQ_FIELD)}; write the row "
                       f"`| **{SEQ_FIELD}** | True |` (False for a block with no flip-flop, latch or memory) in that table")
        elif v == "false":
            out.append(f"{u} is purely combinational (its HDD §0 '{SEQ_FIELD}: False'): it is not an IP — make it a "
                       "sub-module of the module that instantiates it and drop it from that list")
    return out


def soc_bus_problems(has: str) -> list[str]:
    return [] if bus_signals(has) else [
        f"HAS §2: the field '{BUS_FIELD}' does not give the protocol, revision and, after a colon, the signal list every "
        f"IP's slave / register port follows — looked in the field table of §2, found {_found(has, 'system_context', BUS_FIELD)}; "
        f"write the row `| **{BUS_FIELD}** | APB4 (AMBA IHI 0024C): PSEL, PENABLE, PWRITE, PADDR, PWDATA, PSTRB, PPROT, PREADY, "
        "PRDATA, PSLVERR |` (your protocol, revision and signals) in that table"]


_FENCE_BLOCK = re.compile(r"```.*?```", re.S)
_NA = re.compile(r"^\s*(?:\*\*)?N/?A\b", re.I)


def words(text: str) -> int:
    """Words of a document without its diagram sources."""
    return len(_FENCE_BLOCK.sub(" ", text).split())


def hdd_size_limit(hdd: str) -> int:
    """About 1,500 words for an IP without registers and without a state machine (a decoder, an OR, a synchronizer),
    6,000 for the others (the template's targets), with 30 % slack."""
    small = "stateDiagram" not in hdd and bool(_NA.match(section(hdd, "csr_impl").strip()))
    return int((1500 if small else 6000) * 1.3)


_HEADING = re.compile(r"^(#{1,6})\s+(.*)$")


def na_heading_problems(text: str) -> list[str]:
    """Subsections whose whole body is one N/A line (43 of them padded a small SoC's spec set): they get no heading,
    the parent lists them on one "Not applicable: …" line."""
    lines = text.splitlines()
    heads = [(i, len(m[1]), m[2].strip()) for i, ln in enumerate(lines) if (m := _HEADING.match(ln))]
    empty = []
    for k, (i, level, title) in enumerate(heads):
        nxt = heads[k + 1] if k + 1 < len(heads) else (len(lines), 0, "")
        body = [ln for ln in lines[i + 1:nxt[0]] if ln.strip()]
        if level >= 3 and nxt[1] <= level and len(body) == 1 and _NA.match(body[0]):
            empty.append(title.split()[0] if title[:1].isdigit() else title)
    if not empty:
        return []
    return [f"subsections that are only N/A ({', '.join(empty)}): drop their headings and list them on one "
            "'Not applicable: …' line at the start of the parent section"]


def length_problems(hdd: str, has: str) -> list[str]:
    """Length a reviewer called padding in live runs (a 4.9k-word HDD for an OR gate): the HDD over its size, a
    section declared N/A that runs on, a table whose rows are all N/A, a table copied from the HAS."""
    out = na_heading_problems(hdd)
    n, limit = words(hdd), hdd_size_limit(hdd)
    if n > limit:
        out.append(f"the HDD is {n} words (without diagram sources), over the {limit} this IP needs: cut what repeats the "
                   "HAS or another section, N/A boilerplate and tables of N/A rows")
    has_rows = {"|".join(c.lower() for c in r) for _, rows in tables(has) for r in rows if len(r) >= 3}
    for _, title, body in document.parse_sections(hdd):
        text = _FENCE_BLOCK.sub("", body)
        first = next((ln for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("|")), "")
        if _NA.match(first) and "\n### " not in "\n" + text and len(text.split()) > 40:
            out.append(f"{title}: a section that is N/A is one line — this one runs on")
        for head, rows in tables(body):
            if len(rows) >= 2 and all(all(_NA.match(c) or c.strip() in ("", "—", "-") for c in r[1:]) for r in rows):
                out.append(f"{title}: a table whose rows are all N/A ({' | '.join(head)}): write one line instead")
            same = sum("|".join(c.lower() for c in r) in has_rows for r in rows if len(r) >= 3)
            if same >= 3:
                out.append(f"{title}: the table ({' | '.join(head)}) copies {same} rows of a HAS table: refer to it instead")
    return out


_CAT = re.compile(r"\{([^{}]{3,300})\}")
_SIG_PREFIX = re.compile(r"^(?:r|w|i|o)_")


def field_orders(m) -> dict[str, list[str]]:
    """register → its field names, MSB first (reserved left out), of a CsrMap."""
    return {r.name.lower(): [f.name.lower() for f in sorted(r.fields, key=lambda f: -f.msb) if f.name != "reserved"]
            for r in m.registers} if m.has_registers else {}


def field_order_problems(hdd: str, regs: dict[str, list[str]]) -> list[str]:
    """A bit vector the HDD builds from one register's fields (`{RX_READY, TX_EMPTY, r_rx_overrun}`, MSB first) whose
    order differs from the register map (`regs`: register → its field names, MSB first). A live run had the interrupt
    vector reversed against the map: each source paired with another source's enable bit."""
    out = []
    for g in _CAT.finditer(hdd):
        # (an item may carry its source: "`RX_READY` = ~`i_rx_empty`" — the name is left of "=")
        items = [_SIG_PREFIX.sub("", x.split("=")[0].replace("`", "").strip().lower()) for x in g.group(1).split(",")]
        items = [x for x in items if x and x not in ("…", "...")]
        if len(items) < 2 or not all(re.fullmatch(r"[a-z]\w*", x) for x in items):
            continue
        for reg, order in regs.items():
            if all(x in order for x in items):
                idx = [order.index(x) for x in items]
                if idx != sorted(idx):
                    out.append(f"`{{{g.group(1).strip()}}}` puts the fields of register {reg} in another order than its register map "
                               f"(MSB first: {', '.join(order)}): write the vector in the map's order")
                break
    return out


def access_problems(types: set[str], has: str) -> list[str]:
    """Every register access type a map uses is defined in the HAS (§1.7 conventions)."""
    missing = sorted(t for t in types if not re.search(rf"\b{re.escape(t)}\b", has, re.I))
    return [f"access type(s) {', '.join(missing)} used by the register map are not defined in the HAS (§1.7 lists the "
            "register access types)"] if missing else []


_REG_COLS = (("offset", "bits", "bit"), ("access", "type", "reset"))
_REG_HOME = ("hdd_clock_reset", "csr_impl")


def register_problems(hdd: str) -> list[str]:
    """Register details live only in §4 (software reset) and §6 (CSR implementation): a register / field table anywhere
    else (Offset or Bits with Access, Type or Reset) is a second copy that drifts from §6 and the register map."""
    bad = []
    for sid, title, body in document.parse_sections(hdd):
        if sid in _REG_HOME:
            continue
        for head, _ in tables(body):
            h = [c.strip().lower() for c in head]
            if all(any(c.startswith(w) for c in h for w in ws) for ws in _REG_COLS):
                bad.append(title)
                break
    return [f"register details outside §4 / §6 ({', '.join(bad)}): a table of register offsets / bits / access / reset "
            "belongs in §6 only — elsewhere name the register or field and refer to §6"] if bad else []


def operation_problems(hdd: str, has: bool = False) -> list[str]:
    """Every operation has its own drawing: HDD §2.3 lists the IP's operations (Operation | Figure), each row naming a
    WaveDrom figure of the HDD; with `has`, HAS §2.2 lists the system-level flows, each naming a sequence diagram."""
    from q3tui.steps.spec import diagrams

    sid, kind, fig = ("system_context", "sequence", _FIG_HAS) if has else ("internal_interfaces", "timing", _FIG)
    rows = find_table(section(hdd, sid) or hdd, "Operation", "Figure")
    if not rows:
        return ["§2.2 has no table of the system-level operations (Operation | Initiator → target | Figure): list every "
                "flow (each master's write and read of each IP, inputs that reach software, interrupt paths, a refused "
                "access, reset release) with the sequence diagram that shows it"] if has else [
                "§2.3 has no table of the IP's operations (Operation | Figure): list every operation (each bus transaction "
                "type, each function, reset / quiesce) with the timing diagram that shows it"]
    label = lambda m: m.group(0).removeprefix("Figure").strip()  # noqa: E731  (a row may write `HDD-2-7` or `Figure HDD-2-7`)
    waves = {label(m) for f in diagrams.figures(hdd) if f.kind == kind for m in [fig.search(f.caption)] if m}
    # (a figure split into one per operation keeps its number with a letter: `HDD-2-18` is shown by `HDD-2-18a`, `…b`)
    shown = lambda x: x in waves or any(w.startswith(x) and w[len(x):].isalpha() for w in waves)  # noqa: E731
    missing = [r["Operation"] for r in rows if not (m := fig.search(r["Figure"])) or not shown(label(m))]
    if missing:
        return [f"system-level operation(s) without their own sequence diagram: {', '.join(missing[:8])} — draw one "
                "Mermaid sequence diagram per operation and name its label in the Figure column of the §2.2 table"] if has else [
                f"operation(s) without their own timing diagram: {', '.join(missing[:8])} — draw one WaveDrom figure per "
                "operation and name its label in the Figure column of the §2.3 table"]
    return []


def soc_problems(has: str, units: list[str]) -> list[str]:
    """What code finds wrong in the HAS itself for a design split into IPs (the IP list, owners, connections)."""
    out: list[str] = na_heading_problems(has)
    top = document.spec_top_module(has)
    blocks = find_table(section(has, "system_context"), "Block")
    named = {m for r in blocks for m in _MOD.findall(r["Block"])} - {top}
    glue = set(_MOD.findall(field(has, "system_context", GLUE_FIELD)))
    missing = sorted(named - set(units) - glue)
    both = sorted(glue & set(units))
    if both:
        out.append(f"HAS §2: {', '.join(both)} is in both fields '{IP_FIELD}' and '{GLUE_FIELD}' — a module is in one of them: "
                   "with an HDD, or specified in the HAS")
    if not units:  # (the IP list cannot be read: that is the problem; what only follows from it is left out)
        out.append(f"HAS §2: the field '{IP_FIELD}' names no IP — looked in the field table of §2, found "
                   f"{_found(has, 'system_context', IP_FIELD)}; write the row `| **{IP_FIELD}** | {', '.join(sorted(named)) or 'm_<function>, …'} |` "
                   "(every module with state instantiated in the top module) in that table")
    elif missing:
        out.append(f"block(s) of the HAS §2 block table have no HDD (field '{IP_FIELD}'): {', '.join(missing)} — a module "
                   f"instantiated in the top module is named in that field (it gets an HDD) or, for glue the HAS itself specifies, in "
                   f"the row `| **{GLUE_FIELD}** | {', '.join(missing)} |` of the §2 field table")
    reqs = has_reqs(has)
    orphans = sorted(r for r, o in reqs.items() if units and o and o.lower() != "soc" and o not in units)
    if orphans:
        out.append(f"requirement(s) of HAS §8.2 owned by a module without an HDD: {', '.join(orphans[:8])}")
    unowned = sorted(r for r, o in reqs.items() if not o)
    if reqs and unowned and len(unowned) < len(reqs):
        out.append(f"requirement(s) of HAS §8.2 without an Owner: {', '.join(unowned[:8])}")
    ends = {m for c in has_connections(has) for k in ("From IP", "To IP") for m in _MOD.findall(c[k])} - {top}
    stray = sorted(ends - set(units) - glue) if units else []
    if stray:
        out.append(f"HAS §3.5 connects module(s) that have no HDD: {', '.join(stray)} — name each in the §2 field '{IP_FIELD}' "
                   f"or '{GLUE_FIELD}'")
    return out + operation_problems(has, has=True) + soc_bus_problems(has)
