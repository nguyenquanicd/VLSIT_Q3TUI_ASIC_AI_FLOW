"""The spec's files. A template with `documents` (e.g. a HAS and an HDD) has the spec written as several files; everything
else (the step's updates, the section edits, the TUI) works on the spec as one text: `read` joins the files, `write`
puts each section back into its document's file."""

from __future__ import annotations

from pathlib import Path

from q3tui.steps.spec import document
from q3tui.steps.spec.template import SpecTemplate, load_template

SINGLE = "spec.md"


def template_of(spec_dir: Path, builtin: str | None) -> SpecTemplate | None:
    """The template (None if it does not load: the spec is then read as spec/spec.md alone)."""
    try:
        return load_template(spec_dir, builtin)[0]
    except ValueError:
        return None


def paths(spec_dir: Path, template: SpecTemplate | None) -> list[Path]:
    if template is None or not template.documents:
        return [spec_dir / SINGLE]
    return [spec_dir / d.file for d in template.documents]


def _suffix(template: SpecTemplate, doc_id: str) -> str:
    return " — " + next(d.title for d in template.documents if d.id == doc_id)


def read(spec_dir: Path, template: SpecTemplate | None) -> str | None:
    """The spec as one text (None: none of its files exists)."""
    files = paths(spec_dir, template)
    if template is None or not template.documents:
        return files[0].read_text() if files[0].is_file() else None
    preamble, sections, numbers = None, [], []
    for doc, path in zip(template.documents, files):
        if not path.is_file():
            continue
        pre, secs = document._split(path.read_text())
        if preamble is None:  # the title without the document's suffix
            suffix = _suffix(template, doc.id)
            preamble = [ln[: -len(suffix)] if ln.startswith("# ") and ln.endswith(suffix) else ln for ln in pre]
        sections += secs
        numbers += range(doc.number_from, doc.number_from + len(secs))  # (as in its file: an HDD's §1 holds its 1.x)
    return None if preamble is None else document._join(preamble, sections, numbers=numbers)


def write(spec_dir: Path, template: SpecTemplate | None, text: str) -> list[Path]:
    """Write the spec text into its files (each section into its document; an extra section stays with the one before
    it). Returns the files written."""
    files = paths(spec_dir, template)
    spec_dir.mkdir(parents=True, exist_ok=True)
    if template is None or not template.documents:
        files[0].write_text(text)
        return files
    preamble, sections = document._split(text)
    where = template.section_documents()
    groups: dict[str, list] = {d.id: [] for d in template.documents}
    cur = template.documents[0].id
    for sec in sections:
        cur = where.get(sec[0], cur)
        groups[cur].append(sec)
    title = next((i for i, ln in enumerate(preamble) if ln.startswith("# ")), None)
    written = []
    for doc, path in zip(template.documents, files):
        if not groups[doc.id] and not path.is_file():
            continue
        pre = list(preamble)
        if title is not None:
            pre[title] += _suffix(template, doc.id)
        out = document._join(pre, groups[doc.id], doc.number_from)
        if not path.is_file() or path.read_text() != out:
            path.write_text(out)
            written.append(path)
    return written
