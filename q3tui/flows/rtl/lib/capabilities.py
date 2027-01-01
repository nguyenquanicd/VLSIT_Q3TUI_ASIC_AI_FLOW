"""Use the approved HDS contract at the CSR, RTL and smoke boundaries."""

import json
import re
from pathlib import Path

from q3tui.flows.rtl.lib.vlsit_capability_check import check_observations, contract

_LINK = re.compile(r"^\s*\*\*Capability contract:\*\*\s*\[[^\]\n]+\]\(([^)\n]+)\)\s*$", re.M)
_LABEL = "**Capability contract:**"
RUN_PREFIX = "CAPABILITY_RUN "


def linked_sources(project):
    sources = []
    for spec in project.spec_documents():
        if spec.suffix.lower() != ".md":
            continue
        links = _LINK.findall(spec.read_text(encoding="utf-8", errors="replace"))
        sources.extend((spec.parent / link.strip()).resolve() for link in links)
    return sources


def approved(project, spec):
    """Return the source document, or None for a legacy HDS without a declaration."""
    paths = linked_sources(project)
    if not paths:
        for path in project.spec_documents():
            if path.suffix.lower() == ".md" and _LABEL in path.read_text(encoding="utf-8", errors="replace"):
                raise ValueError("use a Markdown Capability contract link to the approved project JSON")
        return None
    if len(paths) != 1 or paths[0].suffix.lower() != ".json" or not paths[0].is_relative_to(project.root.resolve()):
        raise ValueError("provide one capability contract JSON within the project")
    doc = json.loads(paths[0].read_text(encoding="utf-8-sig"))
    parameters = [p["name"] for p in spec.get("parameters", []) if p["name"].startswith("PARA_")]
    contract(doc, parameters)
    return doc


def map_errors(mapping, doc):
    """Compare the actual workbook inputs with the approved capability layout."""
    if doc is None:
        return []
    mode = doc["capabilities"]["mode"]
    if mode == "none" and mapping.has_registers:
        return ["R-093: mode none conflicts with a local software-visible CSR map"]
    if mode != "local":
        return []
    if not mapping.has_registers:
        return ["R-093: local capability contract requires a generated CSR map"]
    candidate = {"capabilities": doc["capabilities"], "registers": [
        {"name": register.name, "offset": register.offset, "fields": [
            {"name": field.name, "type": field.type, "reset": field.reset, "bits": f"[{field.msb}:{field.lsb}]"}
            for field in register.fields]} for register in mapping.registers]}
    try:
        if contract(candidate) != contract(doc):
            raise ValueError("CSR addresses or field positions differ from the approved contract")
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        return [f"R-093: {exc}"]
    return []


def measured(doc, log):
    """Check raw records emitted by completed top-level bus transactions."""
    lines = Path(log).read_text(encoding="utf-8", errors="replace").splitlines() if log else []
    evidence = {"runs": [json.loads(line[len(RUN_PREFIX):]) for line in lines if line.startswith(RUN_PREFIX)]}
    check_observations(doc, evidence)
    return evidence
