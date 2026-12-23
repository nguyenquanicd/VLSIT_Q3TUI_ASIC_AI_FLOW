"""Run an update stage that answers a `SpecPatch` and apply it to a sectioned document.

Edits inside sections are exact replacements applied by code (the Edit tool's rule: `old_text` once in its section);
the edits that do not apply are asked again once, in the same session, with the sections' current text. Whole
sections (new, or rewritten almost entirely) are normalized to the template. A live run measured the old way (every
changed section returned complete) at ~22k output tokens an HDD update — the edits are a few hundred.
"""

from __future__ import annotations

import dataclasses

from q3tui.steps.spec import document
from q3tui.steps.spec.document import SpecPatch


def _resolver(template, text: str):
    tmpl = template.by_id()
    present = {sid for sid, _, _ in document.parse_sections(text)}

    def resolve(sec_id: str, title: str = "") -> str | None:
        if sec_id in tmpl or sec_id in present:
            return sec_id
        return (document.template_id_for(sec_id, title or sec_id, template)
                or (document.section_id_for(title) if title and template.allow_extra_sections else None))
    return resolve


def _sections(ctx, text: str, patch: SpecPatch, template, resolve, where: str) -> tuple[str, list[str]]:
    order = [s.id for s in template.sections]
    tmpl = template.by_id()
    touched = []
    for sec in patch.sections:
        sid = resolve(sec.id, sec.title)
        if sid is None:  # (a live run: "document_control_traceability_…" appended a second §0 as §11)
            ctx.emit("warning", message=f"{where}the patch's section '{sec.id}' ({sec.title}) is not in the template: left out")
            continue
        if sid in tmpl:  # same shape as a freshly written section (template title / field names, no stray heading)
            sec = document.normalize_section(sec, tmpl[sid]) or sec
            if not sec.content.strip() and not sec.fields:
                sec = document.placeholder_section(tmpl[sid])
        text = document.upsert_section(text, sid, tmpl[sid].title if sid in tmpl else sec.title,
                                       document.section_body(sec.fields, sec.content), order)
        touched.append(sid)
    return text, touched


async def run_patch(ctx, stage, text: str, template, where: str = "") -> tuple[str, SpecPatch, list[str]]:
    """(new text, the patch, ids of the sections changed). `where` prefixes the warnings (e.g. "m_uart: ")."""
    order = [s.id for s in template.sections]
    res = await ctx.llm(stage)
    patch: SpecPatch = res.output
    resolve = _resolver(template, text)
    text, touched = _sections(ctx, text, patch, template, resolve, where)
    text, more, problems = document.apply_edits(text, patch.edits, resolve, order)
    touched += more
    if problems:
        secs = {sid: b for sid, _, b in document.parse_sections(text)}
        ids = list(dict.fromkeys(i for e in patch.edits if (i := resolve(e.section)) in secs))
        again = await ctx.llm(dataclasses.replace(stage, resume=res.session_id, prompt=(
            "These edits could not be applied:\n" + "\n".join(f"- {p}" for p in problems)
            + "\n\nThe sections as they are now (the edits that applied are in):\n"
            + "\n".join(f'<section id="{i}">\n{secs[i]}\n</section>' for i in ids)
            + "\n\nReturn ONLY the edits that failed, again, each old_text copied exactly from the text above "
              "(whole lines, unique in its section); no other change, no conflicts.")))
        retry: SpecPatch = again.output
        text, more2 = _sections(ctx, text, retry, template, resolve, where)
        text, more3, problems = document.apply_edits(text, retry.edits, resolve, order)
        touched += more2 + more3
        for p in problems:
            ctx.emit("warning", message=f"{where}an edit of the update could not be applied: {p}")
        patch = patch.model_copy(update={"edits": [*patch.edits, *retry.edits], "sections": [*patch.sections, *retry.sections]})
    return text, patch, list(dict.fromkeys(touched))
