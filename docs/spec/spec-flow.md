# The spec flow (`flows/spec/`)

The first part of the VLSIT RTL flow, ported from `VLSIT_RTL_Generator_AI_Model` (`/autoflow` and its command prompts; the
original orchestrator in `flows/spec/md/autoflow.md`, each step's stage prompts in its `md/skill.md`, Vietnamese — they keep
that wording). Same JSON artifacts (original JSON Schemas in each step's `schemas/`, validated by
`flows/spec/lib/artifacts.py`), same gates, but run by Q3TUI's engine: staleness, update-not-rerun, questions, reset, events,
TUI, assistant. It is Q3TUI's default flow. It ends at the locked configuration; the RTL comes from the [rtl flow](rtl-flow.md),
which reuses these three steps.

```text
spec ─► parse ─► config
 human   Gate 1   Gate 2
         human    auto     (defaults; `pipeline.gate_modes`, `q3tui gate`)
```

No tool role is needed. The steps are LLM stages and code (pyslang for the module map).

The testbench, SVA, verification (simulation, mutation testing, the requirements traceability matrix) and the final document
(`tb`, `sva`, `verify`, `doc`) were part of this flow before; they are removed. Their
artifacts (`selected_testplan.json`, `rtm.json`, `verification_report.json`, `docs/specification.md`) no longer exist.

## Starting point: an intent or a spec

The flow starts at `spec`, which is Q3TUI's spec step with the VLSIT layout (`options: {template: vlsit}`; the original
`/spec_writer` / `/autoflow --describe`):
- **an intent** (`spec/intent.md`, `q3tui run --intent "…"` / `--intent-file FILE`): `spec` writes `spec/spec.md` section by
  section (the 21 sections of the VLSIT ASIC IP Design Specification template: Purpose and Scope … Requirements REQ-<AREA>-<NNN>,
  Features FEAT-NNN (each with its application: the use case it serves), Parameters PARA_* / LPARA_* with constraints C1…, Interfaces,
  Architecture, Functional Behavior (each operation opens with its application), Register pointer to
  the CSR workbook, RTL contract, Verification, Traceability, Assumptions …), reviews it, and asks what the intent leaves open (questions; the spec gate is human by default).
  What you answer is written into the spec, and `parse` follows the changed sections only.
- **a spec** (`--spec FILE`, or a file in `spec/`): `spec` counts as done (user-provided, never rewritten) and the flow starts at `parse`.
- **a whole project of your own** (`q3tui import DIR`, `q3tui run --import DIR`, the assistant's `import_file` with kind
  `all`): see *Importing your own project* below.
A model that puts a table into an invented field of the template gets it moved into the section body (the Parameters table).
The flow `spec_v2` (`pipeline.flow: spec_v2`: spec → hdd → csr → soc_review → parse → config → pdf) writes the spec as
the HAS of hw_spec_template_v2 (`spec/has.md`, §0–§8; for a SoC at SoC level), its step `hdd` one HDD per IP the HAS
names — every module instantiated in the top module, peripherals included (`spec/hdd_<ip>.md`, §0–§10; docs/spec/pipeline.md
"A spec in several documents"), `csr` one register map per IP (`spec/csr/<ip>.json`, the registers' single source of
truth), and `soc_review` checks that they agree; `parse` maps the v2 sections too (its skill: requirement table HAS
§8.2, features HAS §1.2, parameters and constraints HAS §1.5, ports HAS §3, the module table §1.3 of each HDD).
Block diagrams of the v2 templates are netlists in a ```blocks fence (`diagrams: elk` in the template:
`prompts.DIAGRAM_RULES_ELK`): `top <module>`, then one connection per line `<block>.<port> -> <block>.<port> : <width |
bus>` (`<->` a bus both ways; `top.<pin>` a pin of the module). The writer gives only the connections; the pdf step lays
them out with ELK (elkjs, orthogonal wires) and draws them like a vendor manual — pins on the module border (inputs
left, outputs right), port names inside the blocks, buses thick with their name, a width slash, line jumps where wires
cross — and writes an editable copy next to the PDF (`docs/drawio/<document>-<figure>.drawio`). Code checks the netlist
(`diagrams.check_blocks`: the grammar, at most 10 blocks per view, no dead-end block, a port either an input or an
output, the module's pins named in the spec, no clock / reset wires in a data-path view). (D2, `diagrams: d2`, still
draws for older documents.) FSMs Mermaid `stateDiagram-v2` of at most 8 states below a
transition table (State | Encoding | Transition condition | Next state | Outputs) that code compares edge by edge,
WaveDrom lanes linted (a repeated `00` / `11`, lanes of different lengths), sequence diagrams of at most 5
participants and message labels of at most 6 words. Code checks them all (`steps/spec/diagrams.py`: `check_blocks`,
`check_wave`, `check_fsm`, `check_sequence`); every block diagram, WaveDrom and Mermaid state / sequence drawing is also
measured by the renderer's own code (`render.mjs --measure`: the same prelude, layout and page placement as the pdf
step; `diagrams.blocks_text_pt` / `wave_text_pt` / `mermaid_text_pt`). Timing diagrams are labelled T0…Tn over
the clock and widened (WaveDrom `hscale`) until every data label fits its cells. Every operation of an IP has its own
timing diagram: HDD §2.3 starts with a table Operation | Trigger | Figure, and code checks that each row names a WaveDrom
figure of the HDD (`checks.operation_problems`; the reviewer checks the rest). The HAS does the same one level up:
§2.2 lists every system-level flow (Operation | Initiator → target | Figure: each master's write and read of each IP,
inputs that reach software, interrupt paths, a refused access, reset release), each with its Mermaid sequence diagram
(`checks.operation_problems(has, has=True)`, part of `soc_problems`: soc_review hands a missing one back to spec). Register details of an HDD (offsets, bits, access, reset) live only in §6 and the software-reset part of §4
(`checks.register_problems`: a register table elsewhere is a problem); the csr step reads only those two sections of
each HDD, so an HDD edit elsewhere does not redraw the register maps. Every access type a register map uses must be defined in HAS §1.7 (`checks.access_problems`, in the csr
step's map checks); a bit vector an HDD builds from a register's fields (`{RX_READY, TX_EMPTY, …}`) must list them in
the map's order, MSB first (`checks.field_order_problems`, a soc_review code check handed back to the HDD). The
templates ask for concise documents: N/A in one line, every fact once (refer, never copy), an HDD's length after its
IP (about 1,500 words for a combinational / few-flop IP). Code holds them to it (`checks.length_problems`, part of
`unit_problems`): an HDD over 1.3 × its target (1,500 words without registers and state machines, else 6,000; diagram
sources not counted), a section declared N/A that runs on, a table whose rows are all N/A, a table that copies three
or more rows of a HAS table. A subsection that does not apply gets no heading: its parent lists it on one "Not
applicable: …" line (`checks.na_heading_problems`, in the HAS and every HDD). The HAS decides the on-chip bus once (§2 field "On-chip bus standard": protocol,
revision, signal list; `checks.soc_bus_problems`) and every IP with registers has each of those signals
(`checks.bus_problems`); the HDD writer and reviewer get the APB-CSR-Generator's facts (the rtl flow's skill
`apb-csr-tool`: ports, field types, APB4 behavior) instead of guessing them. Only modules with state are IPs: an HDD says "Sequential logic: True | False" (§0), and
soc_review hands one that says False back to the HAS (`checks.combinational_problems`): a purely combinational block is
a sub-module of the module that instantiates it (the top module for SoC glue). The generator facts are those of the
installed APB-CSR-Generator (version 3.7: PSTRB selects the bytes written, a hardware load wins over a software access
of the same cycle). A rule only a requester can keep (wait N cycles after reset …) is a defect: the HAS template asks
for a hardware guard. An open HAS §8.3 issue naming an IP or a requirement it owns appears in that IP's HDD §0
(`checks.open_issue_problems`). HDDs carry no HAS → HDD mapping table: the in-place citations are the dependencies
(`checks.dependencies`), and every HAS subsection naming the IP must be cited; a top module's HDD refers to the HAS
for top-level ports and figures instead of copying them. One whose text would be below 7.5 pt in the PDF
goes to a small stage (`steps/spec/figsplit.py`, stage `figure_split`, each result checked and measured by code, three
tries): a block diagram is redrawn as 2–4 views, a timing diagram split into 2–3 diagrams **one per operation**
(write / read / error…), a sequence diagram into 1–3 (one per phase, or one with shorter labels), a state machine
redrawn as one diagram with short transition labels (never split: its checks need every state). Captions take the
figure's number and a letter (`Figure HDD-1-1a`, `…b`: later numbers and references stay; a view is not split again);
what no split fixes stays a warning (skipped while the renderer — Node with elkjs, the Chromium for Mermaid — is not
installed: the first pdf run installs it).

Updates are **edits**: `spec_update`, `hdd_update` and the fix patch after a review answer a `SpecPatch` whose
`edits` are exact replacements (`section`, `old_text` copied from the document, `new_text`), applied by code
(`steps/spec/patching.py`, `document.apply_edits`: `old_text` once in its section, else it is asked again once in the
same session with the section's current text); whole `sections` only for a new section or one rewritten almost
entirely. (A live run: an HDD update returned ~22k tokens of whole sections; most changes are a few lines.)

### Importing your own project (Q3TUI extension; VLSIT has no import)

Code (`core/importer.py`, no LLM) sorts a folder by its folder names (`rtl/ src/ hdl/` · `doc(s)/`) and, for HDL files outside
such folders, by their content. Only two kinds are imported: spec documents and RTL. Testbench, test and SVA files (folders
`tb/ sim/ test(s)/ verif/ env/ sva/ assert*/ formal/`; content `bind` / `assert property`, classes, programs, `$finish`,
UVM/VMM/SVT) and the documents of a test environment are recognised only to keep them out of the RTL; scripts, Makefiles,
filelists and images likewise: all are listed as left out. Each kind goes to the step that takes it (`StepDef.import_dir`); a
kind no step of the flow takes is reported, not copied. Re-importing a kind replaces its previous import (backed up). In the
spec flow only spec documents are taken; the `rtl` flow also takes RTL.

| Kind | Goes to | What the flow does with it |
|---|---|---|
| spec documents | `spec/ref/` (name clashes get their folder as prefix) | references: the `spec` step's LLM **ports** them into `spec/spec.md` with the template's predefined sections (Overview, Key Features, Parameters `PARA_*`, Interface, …): it reads every document itself (text in the prompt as it is, HTML / PDF with its Read tool — no conversion by code), carries every fact over, keeps module and port names, names parameters by the template (original name noted), and marks what the documents do not cover TBD + a question; the review pass checks it against them. No intent is needed. A re-import updates only the sections the changed documents affect. Only the spec step reads `spec/ref/`; later steps read the ported spec. Documents that were taken as the spec before (identical copies in `spec/`) become references. `--spec FILE` still takes a document as the spec as it is |
| RTL (rtl flow) | the rtl step's own folder | its module names, hierarchy, top and ports (pyslang, at import time: `.q3tui/imports/rtl.json`) are given to `parse` as fact: the module map **is** the imported RTL (`fit_to_design`), a requirement on another module goes to the top. The `rtl` step of the rtl flow then **checks** each imported module (rules, REQ tags, lint) instead of writing it, see [rtl-flow.md](rtl-flow.md) |

The folder imported from, when it lies inside the project (e.g. `ref/<project>/`), is denied to every stage.

## Sessions

`flows/spec/` has `session: fresh`: every stage runs in its own Claude session, its prompt carries everything it needs
(docs/spec/flows.md "Sessions"). `pipeline.session: flow` gives the whole flow one persistent session instead.

## Layout (`project.schemas_dir`)

```text
spec/<ip>_spec.md                       input (or spec step's output); also spec/ref/ (imports), intent.md, template.yaml
schemas/structured_spec.json            parse    Gate 1   (metadata.gate_status, approved_at)
schemas/final_config.json               config   Gate 2   (metadata.gate_2_approved, …)
schemas/questions/<step>.{json,answers.json,md}   questions and answers of every step, the spec step included
reviews/{parse,config}_reviews.json     your per-item reviews (project.reviews_dir; kept across a reset)
.q3tui/…                                internal (backups, run logs)
```

## Steps

| id | kind | LLM stages (read-only unless said) | Code | Gate |
|---|---|---|---|---|
| spec | `spec` (option `template: vlsit`) | as Q3TUI's | | human |
| parse | `vlsit_parse` | `parse_spec`: REQs (`REQ-NNN`, category, `ambiguity_score`, `sva_hint`, feature / parameters affected), parameters, module mapping, ambiguity questions | assemble + validate `structured_spec.json`; `needs_review` when score > 0.3; ambiguous REQs become questions (`spec_gap`; blocking when score ≥ 0.6 after answers cannot settle it), with 2–4 suggested answers each giving its design impact (area / speed / power / complexity), like the spec's; keep / delete / split after 3 rounds; stable ids across updates | 1 human |
| config | `vlsit_config` | `config_overrides` (only when the spec / feedback asks for non-default values) | parameters locked (defaults unless overridden), constraints C1–C5 evaluated by code (`flows/spec/lib/constraints.py`), `final_config.json` | 2 auto (only when all constraints pass) |
| hdd (flow `spec_v2` only) | `spec_hdd` (`flows/spec_v2/hdd/step.py`; options `template: v2_hdd`, `parallel: 4`, `review: true`) | `hdd_write` per IP (first HDD, from the HAS), `hdd_update` per IP (patch: changed HAS sections, its answers, its change requests, template changes), `hdd_review` per new / changed HDD (fresh, a fixed checklist: contract with the HAS, liveness, protocols, data integrity, numbers recomputed, feasibility, FSM tables; `flows/spec_v2/lib/models.Review`) — code problems and blocker / major findings fixed in one `hdd_update` that asks nothing (what it cannot settle is a warning), minor ones and what is left are warnings; each HDD's §0 holds a HAS → HDD mapping (HAS part | HDD sections | What this IP takes from it; code checks it lists every HAS subsection naming the IP and only parts the HAS has: `checks.mapping_problems`); the HAS is cut into parts (`### x.y` subsections and §8.2 REQ rows, `checks.has_parts`) the HDD cites the HAS in place (`(HAS §2.5)`, `Table HAS-2-4`, REQ ids: `checks.hdd_citations`, a citation of a part or id the HAS has not is a problem) and these citations join the table (`checks.dependencies`); a changed part reaches: when its changed lines name ports / parameters / registers / REQs (`checks.changed_symbols`), only the HDD sections using them (`checks.symbol_use`); otherwise the HDDs whose mapping or citations name the part, in those sections (the patch's target); a part nobody uses or maps: the IPs its changed lines name (`touches`); the decisions already settled (the earlier steps' answered / defaulted questions and the IP's own closed ones) go into every prompt and a new question repeating one is left out (`drop_settled`); closed questions are no longer listed | code checks after each write / update (`flows/spec_v2/lib/checks.py`: diagrams, question ids in the text, PARA_ not in HAS §1.5, REQ ids not in HAS §8.2, REQs the HAS gives the IP not traced in §0, the §2.1 port list against HAS §3.5); the parent HAS version in §0 set by code; the HAS's own problems (blocks without an HDD, requirement owners) as warnings; the IPs from the HAS field "IPs with their own HDD"; `spec/hdd_<ip>.md` (numbered from 0); an IP the HAS drops loses its HDD; questions tagged `[<ip>]` (`Q-H…`); nothing to do without the v2 template | auto |
| csr (flow `spec_v2` only) | `spec_csr` (`flows/spec_v2/csr/step.py`; option `parallel`) | `csr_spec_map` per IP: the register map from HAS §5 (the register needs table names the registers) and the IP's HDD, `csr_spec_map_fix` with code's problems (up to 3 tries) | `spec/csr/<ip>.json` (CsrMap, `flows/rtl/lib/models.py`; `has_registers: false` for an IP without registers): completed with `reserved` fields, checked (`flows/rtl/lib/csr.validate`: offsets, overlaps, widths, resets) and against HAS §5.2 (every register it lists for the IP); drafted again only when its HAS sections, HDD, answers or change requests (`[csr:<ip>] …`) changed; questions `[<ip>]` (`Q-R…`; settled decisions passed down, repeats left out, closed ones no longer listed). The rtl flow's `csr` step generates one register block per map (it drafts no map of its own when they exist); the PDF prints the maps | auto |
| soc_review (flow `spec_v2` only) | `spec_soc_review` (`flows/spec_v2/soc_review/step.py`; options `review: true`, `max_rounds: 2`) | `soc_review` (fresh, read-only `Read`/`Grep`/`Glob` of `spec/`): the HAS, each IP's port list and register summary, the HDDs on demand — contradictions between documents (software-reset model, address decode, reset style, I/O budget split, ID widths, register names, numbers) | the code checks of the whole set; blocker / major findings handed back as change requests to their owner (`spec`, `[hdd:<ip>]`, `[csr:<ip>]`) and this step runs again after they are applied (fix loop, `max_rounds` per run); what is left: warnings and `reports/soc_review.md` | auto |
| pdf | `spec_pdf` (`flows/spec/pdf/step.py`) | — | every Markdown spec document in `spec/` (`has.md` + every `hdd_<ip>.md` with the v2 template, `spec.md` otherwise) → `docs/<name>.pdf` (option `diagram_style`: `vendor`, the default — grey boxes, one accent, black wires, IOs as signal names, buses (a width or a bus protocol in the label) heavier — or `color`; a container's name at its top left), a conventions page after §0 written by code (notation, register field types when the document has a register map, the key to timing diagrams when it has one; every WaveDrom timing diagram numbers its clock cycles from 0), typeset by Typst: `pdf/scripts/render.mjs` (Node) turns the Markdown into a JSON document tree and the diagrams into SVG — D2 block diagrams with the ELK layout (role classes and the palette prepended by code), Mermaid FSMs / sequences through headless Chromium (only when a document has one), WaveDrom timing and bit-field figures in Node — and `pdf/scripts/spec.typ` sets it: a cover page (Document ID, title, version, status, owner, date from the first section's fields), a contents page with page numbers and dot leaders, header `DOC-ID \| module` / `Version \| Status` and footer `Internal / Confidential` / `Page X of Y`, each `##` chapter on a new page, no orphan headings, IDs (REQ-…, FEAT-…, OI-…) never broken, `10^12` as a superscript, table headers repeated, captions kept with their figure; a figure wider than 1.8 × its height or with text under 7.5 pt goes on a landscape page, still under 7.5 pt: a warning to split it; a table with `Base address` / `End address` columns gets a memory-map figure, a table whose caption says "pipeline" is coloured; `spec/csr/<ip>.json` becomes the HDD's register appendix (summary, a bit-field figure and field table per register) and the HAS's register summary. A diagram that does not draw is printed as its source with the error, as a warning. The renderer installs itself once into `$Q3TUI_HOME/pdf/` (npm packages and fonts, Typst 0.15.1 and D2 0.11.0 from their releases, the Chrome-for-Testing headless shell of puppeteer's version when needed; `Q3TUI_TYPST`, `Q3TUI_D2`, `Q3TUI_CHROME` point to your own); no Node.js → the step is blocked (`missing_input`). Last in the flow, so it never holds up parse / config | none |

### Review API (code)
`flows/spec/parse/review.py` and `flows/spec/config/review.py`: `reviews`, `review_requirement` / `review_parameter`,
`confirm_all` for the requirements flagged for review (Gate 1) and the parameters changed from their default (Gate 2). `Ops`
wraps them for the TUI keys and the assistant tools.

### Update, not re-run
Every step snapshots what it was built from in `step_meta` and, on the next run, re-does only what changed (an unchanged step
sets `ctx.unchanged`). Scoped change requests name the owner step: `[parse] …`, `[config] …`.

## Formats shared with the rtl flow

- `structured_spec.json` (beyond the schema): `metadata.top_module`; per requirement `sva_hint`, `optional`, `needs_human_decision`,
  `rtl_modules`; top-level `modules: [{name, description, req_ids, instances}]`, `module_order` (leaves first).
  A constraint's `rule` in `final_config.json` is the spec's own (the original schema's `const` pin to one design is dropped).
- The base class of these steps (`VlsitStep`), the artifact helpers and the constraint evaluator live in `flows/spec/lib/`
  (`base.py`, `artifacts.py`, `constraints.py`); the rtl flow imports them.

## Regression target
`examples/axi_downscaler/` (spec of `Result/DOWNSCALER_03_09_2026`): same REQ count order of magnitude, same module set,
artifacts validate against the original schemas.

### Answers to config questions are judged by the model

A question the code cannot decide ("Constraint C8 … cannot be evaluated by code. Does it hold?") is answered `yes` (confirmed in code,
no LLM) or in your own words. Your words are read by the `config_overrides` stage, which returns what it overrides / adds as style
rules **and a judgement per constraint**: `confirm` (it holds), `handover` (the answer changes the rule itself: handed to the spec or
requirements step as a decision) or `followup` (a new blocking question with options). Nothing is routed by a fixed question kind.
