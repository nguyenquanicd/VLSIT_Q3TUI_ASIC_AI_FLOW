"""Split a drawing that would be too small in the PDF into smaller ones: a D2 block diagram into views, a long
WaveDrom timing diagram into one diagram per operation.

Code measures every D2 drawing and every WaveDrom figure as the PDF will place it (`diagrams.d2_text_pt`,
`diagrams.wave_text_pt`); one whose text would be below `diagrams.MIN_TEXT_PT` goes to a small LLM stage that redraws
it as 2–4 views (2–3 timing diagrams). Code checks each (it draws, its text is big enough) and puts them in place of
the figure, captions `Figure X-a`, `Figure X-b`, … (the figure's own number with a letter: later figures and
references to it keep their numbers).
"""

from __future__ import annotations

import re

from pydantic import BaseModel, Field

from q3tui.steps.spec import diagrams, prompts

_FENCE = re.compile(r"^(```+|~~~+)\s*(d2|blocks|wavedrom|mermaid)\s*$")
_LABEL = re.compile(r"^\*?\s*(Figure\s+[^:*]+?)\s*:\s*(.*?)\s*\*?\s*$")
MAX_VIEWS = 4


class FigureView(BaseModel):
    source: str = Field(description="The source of this view (the original's language: a blocks netlist, D2, WaveJSON or Mermaid; no fence)")
    caption: str = Field(description="What this view shows, one sentence (no 'Figure …:' prefix)")


class FigureSplit(BaseModel):
    views: list[FigureView] = Field(description=f"2–{MAX_VIEWS} views that together show the whole drawing")


SYSTEM = ("You redraw one block diagram of a hardware specification as several smaller views, each readable on an A4 "
          "page. Same block ids, labels and classes as the original; together the views show every block and every "
          "connection of the original; a connection to a block drawn in another view ends at a small stub node "
          "labelled `see view <letter>`. Split along the design (data path / control and interrupts / clock and "
          "reset, or one view per sub-system), not at random. Each view `direction: down`, block labels of at most 3 "
          "words, connection labels of at most 3 words (details stay in the text). Reply with the views only.\n\n" + prompts.DIAGRAM_RULES_D2)

WAVE_SYSTEM = ("You split one WaveDrom timing diagram of a hardware specification that is too long to read on an A4 page "
               "into 2–3 smaller timing diagrams, ONE PER OPERATION (e.g. a write, a read, an error response, a reset or "
               "recovery sequence). Each keeps the clock and only the signals and cycles of its operation (at most about "
               "16 cycles), with the same signal names, wave conventions and data labels as the original; together they "
               "show everything the original shows. Reply with the diagrams only (WaveJSON, no fence).")
MAX_WAVES = 3

BLOCKS_SYSTEM = ("You redraw one block diagram of a hardware specification (a ```blocks netlist) as several smaller views, each "
                 "readable on an A4 page. Every view is a netlist of the same grammar with the same `top` line, block and "
                 "port names; together the views show every connection of the original. A block may appear in several "
                 "views; a connection to a block left out of a view becomes a pin of the module in that view only if it is "
                 "one, else it is drawn in the view that has both ends. Split along the design (data path / interrupts and "
                 "control / clock and reset, or one view per sub-system), at most 6–8 blocks per view. Reply with the views "
                 "only (no fence).\n\n" + prompts.DIAGRAM_RULES_ELK)

FSM_SYSTEM = ("You redraw one Mermaid state diagram (`stateDiagram-v2`) of a hardware specification whose text is too small "
              "on an A4 page as ONE diagram that fits: the same states with the same names (they match the state table "
              "above it) and every transition, but short transition labels — a signal or event name, no conditions or "
              "actions (those stay in the transition table and the text); `direction LR` if the machine is long and "
              "narrow. No `note` boxes. Reply with the diagram only (no fence).\n\n" + prompts.DIAGRAM_RULES)

SEQ_SYSTEM = ("You split one Mermaid sequence diagram of a hardware specification that is too wide or too long for an A4 "
              "page into 1–3 smaller sequence diagrams, one per phase (e.g. configure, transfer, completion and "
              "interrupt): at most 5 participants each, message labels of at most 6 words, the same participant names. "
              "If shortening the labels alone makes it fit, return ONE diagram. Reply with the diagrams only (no fence)."
              "\n\n" + prompts.DIAGRAM_RULES)


def _kind(lang: str, source: str = "") -> dict:
    """What differs between a D2 block diagram, a WaveDrom timing diagram and a Mermaid state / sequence diagram when
    they are measured and split (a state machine is never split: its checks need every state in one drawing)."""
    if lang == "wavedrom":
        return {"measure": diagrams.wave_text_pt, "check": lambda src, cap: diagrams.check_wave(src, None),
                "system": WAVE_SYSTEM, "least": 2, "most": MAX_WAVES, "what": "timing diagram", "unit": "timing diagrams",
                "ask": f"Split it into 2–{MAX_WAVES} timing diagrams, one per operation."}
    if lang == "mermaid" and "stateDiagram" in source[:60]:
        return {"measure": diagrams.mermaid_text_pt, "check": lambda src, cap: diagrams.check_fsm(src),
                "system": FSM_SYSTEM, "least": 1, "most": 1, "what": "state diagram", "unit": "diagram",
                "ask": "Redraw it as ONE diagram with short transition labels (conditions stay in the table)."}
    if lang == "mermaid":
        return {"measure": diagrams.mermaid_text_pt, "check": lambda src, cap: diagrams.check_sequence(src),
                "system": SEQ_SYSTEM, "least": 1, "most": 3, "what": "sequence diagram", "unit": "sequence diagrams",
                "ask": "Split it into 1–3 sequence diagrams, one per phase (one if shorter labels are enough)."}
    if lang == "blocks":
        return {"measure": diagrams.blocks_text_pt, "check": lambda src, cap: diagrams.check_blocks(src, cap),
                "system": BLOCKS_SYSTEM, "least": 2, "most": MAX_VIEWS, "what": "block diagram", "unit": "views",
                "ask": f"Redraw it as 2–{MAX_VIEWS} views of at most 6–8 blocks each."}
    return {"measure": diagrams.d2_text_pt, "check": diagrams.check_d2, "system": SYSTEM, "least": 2, "most": MAX_VIEWS,
            "what": "block diagram", "unit": "views", "ask": f"Redraw it as 2–{MAX_VIEWS} views of at most 6–8 blocks each."}


def _blocks(text: str) -> list[tuple[int, int, str, str, str]]:
    """(first line, last line incl. its caption, source, caption line, language) of every D2 / WaveDrom figure."""
    lines, out, i = text.splitlines(), [], 0
    while i < len(lines):
        m = _FENCE.match(lines[i].strip())
        if not m:
            i += 1
            continue
        j = i + 1
        while j < len(lines) and not lines[j].strip().startswith(m.group(1)[:3]):
            j += 1
        k = j + 1
        while k < len(lines) and not lines[k].strip():
            k += 1
        cap = lines[k].strip() if k < len(lines) and _LABEL.match(lines[k].strip()) else ""
        out.append((i, k if cap else j, "\n".join(lines[i + 1:j]), cap, m.group(2)))
        i = j + 1
    return out


def _views_md(views: list[FigureView], caption: str, lang: str = "d2") -> str:
    m = _LABEL.match(caption)
    label = m.group(1) if m else "Figure"
    if len(views) == 1:  # (redrawn smaller, not split: the figure keeps its label)
        return f"```{lang}\n{views[0].source.strip()}\n```\n\n*{label}: {views[0].caption.strip()}*" if m else \
            f"```{lang}\n{views[0].source.strip()}\n```\n\n{caption}"
    parts = []
    for n, v in enumerate(views):
        # (a figure already lettered, `HDD-3-4a`, gets numbered views: `HDD-3-4a1`, `HDD-3-4a2`)
        mark = str(n + 1) if m and label[-1].isalpha() and label[-2].isdigit() else chr(ord("a") + n)
        parts.append(f"```{lang}\n{v.source.strip()}\n```\n\n*{label}{mark if m else ' ' + mark}: {v.caption.strip()}*")
    return "\n\n".join(parts)


def _problems(views: list[FigureView], lang: str = "d2", source: str = "") -> tuple[list[str], float | None]:
    """What is wrong with the views, and their smallest text (None: one does not draw)."""
    k = _kind(lang, source)
    out, sizes = [], []
    if not k["least"] <= len(views) <= k["most"]:
        out.append(f"give {k['least']}–{k['most']} {k['unit']} (got {len(views)})" if k["least"] != k["most"]
                   else f"give exactly {k['most']} {k['unit']} (got {len(views)})")
    for n, v in enumerate(views):
        letter = chr(ord("a") + n)
        out += [f"view {letter}: {p}" for p in k["check"](v.source, v.caption)]
        pt = k["measure"](v.source)
        if pt is None:
            out.append(f"view {letter}: it does not draw (check the syntax)")
        elif pt < diagrams.MIN_TEXT_PT:
            out.append(f"view {letter}: its text would still be {pt:.1f} pt (< {diagrams.MIN_TEXT_PT}): "
                       + ("fewer cycles / signals" if lang == "wavedrom" else "shorter labels / fewer participants"
                          if lang == "mermaid" else "fewer blocks per view"))
        sizes.append(pt)
    return out, (None if not sizes or None in sizes else min(sizes))


async def split_large(ctx, text: str, cwd, where: str = "") -> str:
    """`text` with every too-small D2 / WaveDrom figure replaced by smaller ones that fit (unchanged when none is too
    small, the tools are not installed, or no split helps; then the size check's warning stays)."""
    from q3tui.llm.runtime import Stage

    blocks = _blocks(text)
    lines = text.splitlines()
    changed = False
    for first, last, source, caption, lang in reversed(blocks):  # (from the end: earlier line numbers stay right)
        k = _kind(lang, source)
        if lang == "mermaid" and not re.match(r"\s*(stateDiagram|sequenceDiagram)", source):
            continue  # (other Mermaid drawings: not measured)
        pt = k["measure"](source)
        if pt is None or pt >= diagrams.MIN_TEXT_PT:
            continue
        name = (caption.strip("*_ ") or f"a {k['what']}")[:60]
        label = _LABEL.match(caption)
        if label and re.search(r"-\d+[a-z]\d*$", label.group(1)):  # (a view already: `HDD-1-1a` is not split into `…a1a`)
            ctx.emit("warning", message=f"{where}{name}: {pt:.1f} pt text; it is a view of a split figure already: not split again")
            continue
        prompt = (f"This {k['what']} ({name}) would be printed with {pt:.1f} pt text (< {diagrams.MIN_TEXT_PT} pt, even "
                  f"on a landscape page). {k['ask']}\n\n```{lang}\n{source}\n```\n\n{caption}\n")
        session, views, best = None, None, None
        for attempt in range(3):  # (a live run: 4 of 6 splits still a little small after 2 tries)
            res = await ctx.llm(Stage(name="figure_split", system_prompt=k["system"], prompt=prompt, cwd=cwd, builtin_tools=[],
                                      output_model=FigureSplit, resume=session))
            session = res.session_id
            cand = res.output.views
            problems, smallest = _problems(cand, lang, source)
            if not problems:
                views = cand
                break
            if smallest is not None and smallest > pt and (best is None or smallest > best[1]):
                best = (cand, smallest, problems)  # (better than the original, not yet good enough)
            prompt = "Your views have these problems; answer the corrected views:\n" + "\n".join(f"- {p}" for p in problems)
        if views is None and best is not None:
            views = best[0]
            ctx.emit("warning", message=f"{where}{name}: split into {len(views)} {k['unit']} (smallest text {best[1]:.1f} pt); "
                                        f"left: {'; '.join(best[2][:2])}")
        if views is None:
            ctx.emit("warning", message=f"{where}{name}: could not be split into {k['unit']} that draw: kept as it is")
            continue
        lines[first:last + 1] = _views_md(views, caption, lang).splitlines()
        changed = True
        ctx.emit("log", message=f"{where}{name}: {pt:.1f} pt text, split into {len(views)} {k['unit']}")
    if not changed:
        return text
    return "\n".join(lines) + ("\n" if text.endswith("\n") else "")
