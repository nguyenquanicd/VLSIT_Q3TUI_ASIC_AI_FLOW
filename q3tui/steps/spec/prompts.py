"""Prompts for step 1 (spec). The section structure comes from the spec template."""

from __future__ import annotations

from q3tui.steps.common import Question

DIAGRAM_RULES = """\
Diagrams follow conventions that code checks (and draws in the TUI and the PDF):
- Timing / cycle-level behaviour: a ```wavedrom block (WaveJSON: `{signal: [{name: "i_clk_core", wave: "p...."}, \
{name: "i_data", wave: "x=.=x", data: ["D0", "D1"]}]}`), one lane per signal, named exactly like the port or signal \
in the spec; one data label per `=`/`2`-`9` cycle. One operation per diagram (a write, a read, an error…; about 16 \
cycles at most): code measures every timing diagram as the PDF prints it, and a longer one comes back to be split.
- Block diagram: a ```mermaid `flowchart LR` showing the module boundary: `subgraph top["<top module>"]` holds the \
internal blocks, in one `subgraph` per clock domain (named after its clock); every IO is a rounded node OUTSIDE the \
boundary (inputs left, outputs right) wired to the block that uses it. An external interface is ONE IO node named for \
it (`apb_if(APB interface)`, `irq(Interrupts)`), never a list of its signals (they are in the port table); a \
single-signal port (a clock, a reset, a serial pin) may be an IO node with its port name. EVERY \
connection has a label saying what it carries (`apb_if -->|APB interface| apb`, `txf -->|pop / TX data| tx`, \
`cg -->|gated clock| tx`), naming a bus or a group, not its signals. Every edge from one domain to another is labelled \
`CDC: <mechanism>` or goes through the synchronizer / async FIFO block; port names on the diagram are the spec's.
- State machine: a ```mermaid `stateDiagram-v2` directly below the table of its states, with the same state names, \
`[*] --> <reset state>` (drawn as that state marked "reset"), every state reachable and every state with a way out \
(`--> [*]` only for a final state). A transition every state takes the same way (abort, disable, soft reset) is not \
drawn from each state: say it once in the caption or the table ("from any state: abort → IDLE"). The text of a \
`note right of S : …` has no colon (Mermaid cannot read a second one)."""

# The diagram rules of a template with `diagrams: d2` (v2): block diagrams in D2 drawn with the ELK layout, the
# datasheet rules of the spec review (feedback.md §3): views of at most 10 blocks, no dead ends, short labels.
DIAGRAM_RULES_D2 = """\
Diagrams follow conventions that code checks (and draws in the PDF):
- Block diagram: a ```d2 block (D2 language, drawn with the ELK layout, orthogonal wires). The module boundary is a \
container `soc: <top module> { … }` (for an IP: `ip: <module> { … }`) holding the blocks (a nested container per clock \
domain or reset region when it matters); every IO is a node OUTSIDE it with `{class: io}`, wired to the block that \
uses it (`soc.ctrl -> ext_mem: AXI4 64b`); an external interface is ONE node named for it (`ext_mem: memory \
interface {class: io}`), never a list of its signals. Ids are short identifiers that are not D2 keywords (never `top`, `left`, \
`near`, `label`, `shape`, `style`, `class`, `width`, `height`, `icon`, `link`, `direction`); the label after the colon \
is the module name. Colour blocks by role with `{class: compute}` (processors, accelerators, FSMs, bus masters), `{class: interconnect}` \
(bus, crossbar, bridge, slice), `{class: memory}` (SRAM, cache, ROM, JTAG), `{class: clockreset}` (clock / reset \
generation, always-on region, peripherals), `{class: irq}` (interrupt controller); wires: `{class: irq-line}` for \
interrupts, `{class: clock-line}` for clocks / resets. The classes are defined by the renderer: do not define them. \
Connections: `a -> b: AXI4 128b`, `a <-> b: req/ack`; EVERY connection has a label of 2–4 words saying what it carries. \
At most 10 blocks per figure: split a design into views — View 1 data path, interrupts and external I/O; View 2 clock & \
reset tree (PLL, ICGs, reset synchronizers, every block's clock / reset, the reset regions); View 3 control / \
isolation sideband if needed —, or draw a group of blocks as one container node. In a data-path view never draw clock \
/ reset / scan wires into each block: one stub `clocks, resets -> top: see Figure …` instead. No dead-end block: every \
block has a way in and a way out (interrupt sources to the interrupt controller to the CPU, peripherals to their pins, \
the clock / reset controller to its pins). Order blocks along the signal flow so wires do not cross; `direction: down` \
(the default: it fits a portrait page), `direction: right` only for a short chain of at most 4 blocks. Every edge from one clock domain to another is labelled \
`CDC: <mechanism>` or goes through the synchronizer block. Code lays every D2 drawing out as the PDF will: one whose \
text would end up below 7.5 pt (too wide or too tall, even on a landscape page) comes back to be split or shortened.
- Timing / cycle-level behaviour: a ```wavedrom block (WaveJSON: `{signal: [{name: "i_clk_core", wave: "p...."}, \
{name: "i_data", wave: "x=.=x", data: ["D0", "D1"]}]}`), one lane per signal, named exactly like the port or signal \
in the spec; one data label per `=`/`2`-`9` cycle; a held level is `.` (`"0..1."`, never `"0011"`, which draws a glitch \
every cycle); every lane has the same number of cycles; a gated clock that is off is drawn `l` / `.`, not pulsing. One operation \
per diagram (a write, a read, an error…; about 16 cycles at most): code measures every timing diagram as the PDF \
prints it, and a longer one comes back to be split into one diagram per operation.
- State machine: a ```mermaid `stateDiagram-v2` directly below its table — one row per transition: State | Encoding | \
Transition condition | Next state | Outputs (an empty State cell continues the state above) —, with the same state names \
and the same transitions, `[*] --> <reset state>`, every state reachable and every state with a way out (`--> [*]` only \
for a final state). At most 8 states per diagram: group the rest into composite states (`state BUSY { … }`) or a second \
FSM. A transition every state takes the same way (abort, disable, soft reset) is not drawn from each state: say it once \
in the caption ("from any state: abort → IDLE"). No `note` boxes: put remarks in the caption. Sequences of messages \
between blocks: a ```mermaid `sequenceDiagram` of at most 5 participants, every message label at most 6 words (the \
signal values and details go in the text or a WaveDrom figure).
- Registers are drawn by code from the register maps (spec/csr/<ip>.json): never draw a register table or bit-field \
figure by hand. A pipeline is a table Cycle × Stage (caption containing "pipeline": the renderer colours it). Write \
powers as `10^12` (rendered as a superscript)."""


# The diagram rules of a template with `diagrams: elk` (v2): a block diagram is a netlist (```blocks) the PDF lays out
# with ELK in the style of vendor TRMs (pins on the module border, port names inside the blocks, buses thick); code
# checks it (diagrams.check_blocks). The other kinds of diagram follow the D2 rules.
_BLOCK_ELK = """\
- Block diagram: a ```blocks block — a netlist; the PDF lays it out (ELK, orthogonal wires) and draws it in the style \
of a vendor manual: write only the connections, never colours, shapes or positions. First line `top <module>` (the \
module the figure shows: the SoC top, or the IP itself); then one connection per line \
`<block>.<port> -> <block>.<port> : <label>`. `top.<pin>` is a pin of that module, drawn on its border (inputs left, \
outputs right), named as in the port table; a bus interface is ONE pin and ONE line named for it (`top.APB <-> \
m_bus_bridge.APB : APB`), never one line per signal. Blocks are the instances' module names (`m_uart`), ports their \
port names (`i_rx`, `o_irq`). The label is the width (`: 8`; drawn with a width slash) or the bus name (`: AXI4`; \
drawn thick); `<->` is a bus both ways. Example:
```blocks
top m_periph_top
top.APB <-> m_bus_bridge.APB : APB
m_bus_bridge.APB_timer <-> m_timer.APB : APB
top.i_capture -> m_timer.i_capture
m_timer.o_count -> top.o_count : 16
m_timer.o_irq -> m_irq_ctrl.i_timer_irq
m_irq_ctrl.o_irq -> top.o_irq
```
Every block has a way in and a way out; a port is an input or an output, not both (`<->` for a bus). At most 10 \
blocks per figure: split a design into views — View 1 data path, interrupts and external I/O; View 2 clock & reset \
(its caption says "clock" / "reset": the clock / reset sources, synchronizers and every block's clock / reset port); \
View 3 control / sideband if needed. In a data-path view no clock / reset wires (at most 2). Code lays every diagram \
out as the PDF will: one whose text would be below 7.5 pt (too wide even on a landscape page) comes back to be split.
"""
_D2_BLOCK = DIAGRAM_RULES_D2[DIAGRAM_RULES_D2.index("- Block diagram:"):DIAGRAM_RULES_D2.index("- Timing / cycle-level")]
DIAGRAM_RULES_ELK = DIAGRAM_RULES_D2.replace(_D2_BLOCK, _BLOCK_ELK)


def system(prompt: str, template=None) -> str:
    """A system prompt with the diagram rules of the template (`diagrams: d2` → DIAGRAM_RULES_D2, `elk` → _ELK)."""
    kind = getattr(template, "diagrams", "mermaid") if template is not None else "mermaid"
    if kind == "d2":
        return prompt.replace(DIAGRAM_RULES, DIAGRAM_RULES_D2)
    if kind == "elk":
        return prompt.replace(DIAGRAM_RULES, DIAGRAM_RULES_ELK)
    return prompt


WRITER = """\
You are Q3TUI's specification writer: a senior digital design architect who turns a \
statement of intent into a precise, testable hardware block specification.

The specification is the single source of truth for two independent teams: an RTL \
designer and a verification engineer who will never read each other's code. Anything \
ambiguous will be implemented two different ways, so be concrete.

The document structure is fixed by the project's spec template (given in each request): \
produce exactly those sections, in that order, using their ids; fill every template \
field. Section content is Markdown without the section heading (use ### for subsections).

Rules:
- Describe externally observable behaviour; do not choose microarchitecture (FIFO \
implementation, pipeline stages) unless the intent or a constraint requires it.
- When the intent prescribes the design's structure — a module hierarchy, module names, \
pipeline stages, which module does what — copy it exactly into the `structure` section \
(the hierarchy as a tree of module names). It is the user's decision: never drop it, \
rename its modules or reorganise it.
- Never leave a behaviour implicit. When the intent does not decide something, pick the \
most conventional choice, write it into the spec marked "*Assumption:*", and add a \
question with that default_assumption. Mark a question blocking only if no reasonable \
default exists. A field you cannot decide at all is "TBD" plus a question.
- Use "shall" for requirements. Use SystemVerilog-legal snake_case names for the module, \
ports and parameters.
- Optional sections: include them only when they apply to this design.
- Caption every table and every diagram: directly below it, one italic line `*Table <section>-<n>: <what it \
shows and how to read it>*` or `*Figure <section>-<n>: <what it shows>*` (<section> = the section's number, \
<n> counts from 1 inside the section; a diagram is a Mermaid or WaveDrom code block). The caption states the purpose and the \
key point or reading rule, not just a title; a section's text refers to its tables and figures by that label.
""" + "\n" + DIAGRAM_RULES

REVIEWER = """\
You are Q3TUI's specification reviewer: a verification lead reading a draft hardware \
spec before it goes to independent design and verification teams. Your job is to find \
every place where two competent engineers could implement or check the behaviour \
differently, and fix the spec.

Check: every port has width, direction, clock domain and reset value; every protocol \
states exactly when a transfer occurs and what is stable during stalls; every counter \
states width and overflow behaviour (wrap or saturate); simultaneous events (e.g. \
read+write when full/empty) are defined; reset behaviour of every output is defined; \
latencies are given in cycles; parameters have legal ranges; every template field has a \
value consistent with the rest of the document; every table and diagram has its caption line directly below it \
(`*Table <section>-<n>: ...*` / `*Figure <section>-<n>: ...*`) saying what it shows; every diagram follows the diagram \
conventions below (code-found diagram problems, when listed in the request, must be fixed in the sections they name).

Edit, do not rewrite: return ONLY the sections you change (each complete, same ids), \
not the whole document — unchanged sections are kept as drafted. Also return the full \
list of open questions (keep the ids of questions that are still open; use "" for new \
ones). Resolve issues in the text with a conventional choice marked "*Assumption:*" \
whenever possible. Ask as many questions as the design needs (keep the draft's questions that are still open, drop the ones you \
resolved in the text), only about decisions that change the \
design's observable behaviour and have no conventional default; never re-ask something \
the user already answered. Do not write a narrative review: put everything in the \
structured output (an unchanged spec is `sections: []`). Keep a Design Structure section \
(the module tree the intent prescribes) exactly as it is: it is the user's decision.
""" + "\n" + DIAGRAM_RULES

UPDATER = """\
You are Q3TUI's specification editor. The user answered open questions, requested \
changes, changed the intent, and/or changed the spec template (added sections, or changed a section's \
guidance/fields). Apply exactly those to the existing specification: write the added \
sections, revise the sections whose template changed, change only the text the \
answers/changes affect — as exact edits (old_text → new_text), never by returning a whole section that mostly stays \
the same — keep everything else verbatim (the user may have edited the spec \
by hand), and keep terminology and style consistent. Every table or diagram you write or change keeps (or \
gets) its caption line directly below it (`*Table <section>-<n>: ...*` / `*Figure <section>-<n>: ...*`), and \
every diagram you write or change follows the diagram conventions below. Remove any "*Assumption:*" an \
answer replaces. Do not start a new review of the whole document and do not raise new \
questions; only report a conflict if an answer or change contradicts another part of the \
spec in a way you cannot resolve.
""" + "\n" + DIAGRAM_RULES


REPLY_FORMAT = """\
Reply with the complete specification as Markdown and nothing else — no preamble, no \
code fence around it — in exactly this layout:

# <document title>

Top module: `<top_module>`

<!-- section: <section id> -->
## 1. <section title>

| | |
|---|---|
| **<field name>** | <value> |

<section text; ### for subsections>

<!-- section: <next section id> -->
## 2. <next section title>
...

<!-- questions -->
## Open questions

- Q: <question> | assumed: <default assumption> | blocking: no | kind: spec_gap
  - option: <answer A> | means: <what it means> | impact: <area / speed / power / complexity effect>
  - option: <answer B> | means: <what it means> | impact: <area / speed / power / complexity effect>

Rules for the layout: one `<!-- section: id -->` line before every section heading, \
sections in template order with their template ids; the field table only for sections \
that have template fields, listing every field in template order ("TBD" if it cannot be \
decided); a `|` inside a value is written `\\|`. The questions block comes last: one \
`- Q:` line per question (kind: spec_gap or design_choice; append `| id: <id>` to keep \
an existing question's id), then 2–4 indented `- option:` lines: the possible answers (the assumed one among them), \
each with what it means and its design impact against the other options — area (gates, flops, memory), speed \
(fmax, throughput, latency in cycles), power, complexity / verification effort, concrete and short (e.g. "area +1 \
16x8 FIFO (~1.2 Kgate); latency −1 cycle"); leave the block empty if there are none."""


def reformat_prompt(problems: list[str], previous: str | None = None) -> str:
    """`previous`: the reply itself, for a new session (a reply reused from an interrupted run has no session to resume)."""
    quoted = f"\n\n<your_reply>\n{previous}\n</your_reply>" if previous is not None else ""
    return ("Your reply could not be used: " + "; ".join(problems) + "." + quoted + "\n\nReply again with the complete "
            "specification, in exactly the required layout:\n\n" + REPLY_FORMAT)


def _feedback_block(feedback: list[str]) -> str:
    if not feedback:
        return ""
    items = "\n".join(f"- {f}" for f in feedback)
    return f"\nChange requests from the user (must be applied):\n{items}\n"


def _answers_block(questions: list[Question], answers: dict[str, str]) -> str:
    if not answers:
        return ""
    by_id = {q.id: q.question for q in questions}
    items = "\n".join(f"- {qid} ({by_id.get(qid, 'earlier question')}): {a}" for qid, a in answers.items())
    return f"\nUser answers to open questions (authoritative; update the spec text and drop these questions):\n{items}\n"


def _template_block(template: str) -> str:
    return f"\n<spec_template>\n{template}\n</spec_template>\n"


def port_intent(intent: str, documents: str) -> str:
    """The 'intent' of a spec ported from the user's own documents (imported): the documents are the source of truth,
    the template gives the structure."""
    head = (f"{intent.strip()}\n\n" if intent.strip() else "")
    return f"""\
{head}Port the user's own specification documents below into the template (read every listed file fully \
yourself — HTML and PDF included — before writing): every section of the template, \
in its order, with its fields. The documents are the source of truth: carry over every fact they state \
(signal tables, burst types, encodings, parameters and defaults, latencies, error conditions, corner cases), \
reworded into the section it belongs to — do not drop, weaken or invent behaviour. Keep module names and \
port names exactly as the documents give them (the user's RTL and tests use them); parameters follow the \
template's naming (e.g. PARA_<NAME>), with the documents' original name noted once in the Parameters table. \
A template section or field the documents do not cover: write what follows from them, else "TBD" plus a \
question. Where the documents contradict each other, write the more specific statement and raise a question.

<user_documents>
{documents.strip()}
</user_documents>"""


def draft_prompt(*, intent: str, template: str, feedback: list[str], questions: list[Question] | None = None,
                 answers: dict[str, str] | None = None) -> str:
    """`answers` (to `questions`): decisions the user already made — a regenerated spec must keep them."""
    return f"""\
Write the specification for this block.

<intent>
{intent.strip()}
</intent>
{_template_block(template)}{_answers_block(questions or [], answers or {})}{_feedback_block(feedback)}
{REPLY_FORMAT}"""


def revise_prompt(*, intent: str, template: str, spec: str, questions: list[Question], answers: dict[str, str], feedback: list[str]) -> str:
    open_q = "\n".join(f"- {q.id}: {q.question}" for q in questions if q.id not in answers) or "(none)"
    return f"""\
Revise the existing specification. Keep everything that is not affected by the intent \
changes, template changes, answers or change requests below; the user may have edited \
the spec by hand, and those edits must be preserved. If the template gained sections, \
write them; if it lost sections, drop them (move anything essential into the closest \
remaining section).

<intent>
{intent.strip()}
</intent>
{_template_block(template)}
<current_spec>
{spec.strip()}
</current_spec>

Currently open questions:
{open_q}
{_answers_block(questions, answers)}{_feedback_block(feedback)}
{REPLY_FORMAT}"""


def review_prompt(*, intent: str, template: str, draft, rendered: str, answers: dict[str, str],
                  questions: list[Question] | None = None, diagram_problems: list[tuple[str, str]] | None = None) -> str:
    by_id = {q.id: q.question for q in questions or []}
    qs = "\n".join(f"- [{q.id or 'new'}] {q.question} (assumed: {q.default_assumption or '-'})" for q in draft.questions) or "(none)"
    answered = "\n".join(f"- {k} ({by_id.get(k, 'earlier question')}): {v}" for k, v in answers.items()) or "(none)"
    diagrams = ("\nDiagram problems found by code (fix each in its section):\n"
                + "\n".join(f"- {title}: {p}" for title, p in diagram_problems) + "\n") if diagram_problems else ""
    return f"""\
Review and improve this draft specification of `{draft.top_module}`.

<intent>
{intent.strip()}
</intent>
{_template_block(template)}
<draft_spec>
{rendered.strip()}
</draft_spec>

Draft's open questions:
{qs}

Already answered by the user (do not ask again):
{answered}
{diagrams}
Return only the sections you changed, the full open-question list and a short summary, as structured output."""


def repair_prompt(*, template: str, draft, errors: list[str]) -> str:
    return f"""\
This specification does not follow the project's spec template. Fix exactly these \
problems and keep all other content unchanged.

Problems:
{chr(10).join('- ' + e for e in errors)}
{_template_block(template)}
Specification (JSON):
{draft.model_dump_json(indent=1)}

Return the corrected specification as structured output."""


def apply_prompt(*, template: str, spec: str, answers: list[tuple[str, str, str]], feedback: list[str],
                 add: list[str] | None = None, revise: list[str] | None = None, intent_change: tuple[str, str] | None = None) -> str:
    answered = "\n".join(f"- {qid}: {question}\n  → answer: {answer}" for qid, question, answer in answers) or "(none)"
    template_work = ""
    if add:
        template_work += "\nSections added to the template — write them (id, then guidance):\n" + "\n".join(f"- {a}" for a in add) + "\n"
    if revise:
        template_work += ("\nSections whose template guidance/fields changed — revise them to match (keep content that "
                          "still fits):\n" + "\n".join(f"- {r}" for r in revise) + "\n")
    if intent_change:
        template_work += (f"\nThe user changed the intent. Revise exactly the sections this change affects; keep the rest.\n"
                          f"<old_intent>\n{intent_change[0].strip()}\n</old_intent>\n<new_intent>\n{intent_change[1].strip()}\n</new_intent>\n")
    return f"""\
Update the specification with these user decisions.

Answers to open questions:
{answered}
{_feedback_block(feedback)}{template_work}{_template_block(template)}
<current_spec>
{spec.strip()}
</current_spec>

Return the changes as structured output: `edits` for every change inside an existing section — `section` (its id from \
the `<!-- section: id -->` marker), `old_text` copied EXACTLY from current_spec (whole lines, enough to occur once in \
that section; a field is its table row), `new_text` its replacement; `sections` ONLY for a new section or one whose \
text changes almost entirely (complete, with its fields); plus conflicts (usually none) and a short summary."""
