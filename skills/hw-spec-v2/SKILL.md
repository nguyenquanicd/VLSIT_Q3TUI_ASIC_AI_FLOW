---
name: hw-spec-v2
description: Write the hardware specification of a chip or IP from a short intent, in the hw_spec_template_v2 format - a HAS (Hardware Architecture Specification) for the whole design, one HDD (Hardware Detailed Design) per IP, one register map per IP as JSON - then cross-review them and print them to PDF. Use when asked for a HAS, HDDs, a spec of a SoC / IP, or "spec flow v2".
---

# hw-spec-v2: HAS + one HDD per IP + register maps + review + PDF

The same work as Q3TUI's `spec_v2` flow (spec → hdd → csr → soc_review → pdf), done by you in this session.
Code checks and the PDF come from Q3TUI's own code through two scripts; everything else is yours.

`Q3TUI` below is the Q3TUI repository (default `/home/bytecody/quoc_ws/VLSIT_Q3TUI_ASIC_AI_FLOW`, or `$Q3TUI_REPO`).
`SKILL` is this skill's folder. Run the scripts as

```bash
uv run --project "$Q3TUI" python "$SKILL/scripts/check.py" .   # code checks, one problem per line
uv run --project "$Q3TUI" python "$SKILL/scripts/pdf.py" .     # docs/*.pdf (+ docs/drawio/)
```

## Outputs (in the current folder)

- `spec/has.md` — the HAS, sections numbered from 0.
- `spec/hdd_<ip>.md` — one HDD per IP named in the HAS field "IPs with their own HDD", sections from 0.
- `spec/csr/<ip>.json` — one register map per IP (`{"has_registers": false}` for an IP without registers).
- `reports/review.md` — what the reviews found and what you changed; what is still open.
- `docs/has.pdf`, `docs/hdd_<ip>.pdf` — printed by `scripts/pdf.py`.

## Document format (code reads it: keep it exact)

```markdown
# HAS: <top module>, <what it is> — Hardware Architecture Specification (HAS)

Top module: `<top module>`

<!-- section: has_control -->
## 0. Document Control

| | |
|---|---|
| **Document ID** | HAS-<TOP>-001 |
| **<field name>** | <value> |

### 0.1 Revision history
...
```

- Every section of the template, in its order: a marker line `<!-- section: <id> -->`, then `## <n>. <title>`
  (n from 0), then the section's fields as a two-column table `| **<field>** | <value> |` (the template lists them),
  then the content with `### <n>.<m>` subsections as the template's guidance numbers them.
- An HDD's title line is `# <ip module> — <what it is>`; its §0 fields include "Parent HAS version".
- Caption every table and every figure on the line directly below it, in italics:
  `*Table HAS-<chapter>-<n>: <what it shows and how to read it>*`, `*Figure HDD-<chapter>-<n>: …*`
  (HAS- in the HAS, HDD- in an HDD; n counts from 1 inside the chapter).
- What the intent does not decide: pick the most conventional choice, write it marked "*Assumption:*", and list
  it as an open issue (HAS §8.3 / HDD §0). Never leave a placeholder.
- Concise: N/A is one line; every fact is written once, in the document and section that own it, and referred to
  elsewhere by its label ("HAS Table HAS-2-4", "REQ-INT-002"). An HDD never copies a HAS table. An HDD is as short as
  its IP allows: 1,500 words is a ceiling for an IP without registers and state machines and 6,000 for the largest IP
  of a small SoC, never a target, and there is no minimum. Padding (restating the HAS, N/A boilerplate, repeated
  open-issue tables) is a defect.

## Steps

Read `reference/has_template.md`, `reference/diagrams.md` before writing anything.

0. **Reference cards** — read `reference/protocols/README.md`. List every protocol and common function the intent
   and your design use (the on-chip bus, each peripheral, reset synchronization, interrupts, every clock-domain crossing and input filter) and read its card in
   `reference/protocols/`. For one with no card, research it as that README says (primary sources only, quotes with
   URLs in `spec/ref/<name>.md`, a draft card `spec/ref/card_<name>.md`). Cards are checklists, never cited: each
   invariant is stated once, in the document that owns it (SoC-wide bus / reset / interrupt rules in the HAS, the
   HDDs refer to that HAS part and add only what is particular to the IP). Cite a primary source only when it is in
   HAS Table HAS-0-2.

1. **HAS** — write `spec/has.md` from the intent, every section of `reference/has_template.md`. In §2, the field "IPs
   with their own HDD" names every module with state the top instantiates (each gets an HDD) except the top's glue
   modules: a reset synchronizer, a plain multi-flop synchronizer, an interrupt OR / combiner, an address decoder /
   response mux / default slave. A glue module is a real module with an `m_` name like every other module
   (`m_rst_sync`, `m_apb_decoder`, `m_irq_or`; one module, instantiated once per use, named in the text by instance
   when needed). It is never in that list, even with flip-flops, and gets no HDD and no register map; the next field,
   "Glue modules without an HDD", names it (only the comma-separated module names, or `none`; a module is in exactly
   one of the two fields). The HAS specifies it fully (ports, exact behaviour, latency) in the section that owns its
   topic — reset §4.2, interrupt combining §5.4, decode and the unmapped-address answer §3.2 — with its requirements
   in §8.2 owned by `SoC`; it appears under its `m_` name, like any IP, in the §2.2 block table and the §3.5 table. The field
   "On-chip bus standard" fixes once the protocol, revision and signal list
   every IP's slave / register port follows (APB4 with PSTRB and PPROT when the registers come from the generator; then §3.2
   contains the block CSR-BUS of `reference/csr_generator.md` verbatim, only its tie-off values filled in, and the
   decoder and default slave answer with its timing; §4.2 contains the block RST-BUS of
   `reference/protocols/reset_sync.md` verbatim, only its names filled in, once per APB clock domain, and §8.2 has a
   requirement for the answer to a transfer refused in reset and one for the transfer that straddles the release;
   §5.4 has the buffer service table of the template); §2.2 has the table of every
   system-level operation (each master's write AND read of each IP, inputs that reach software, interrupt paths, a
   refused access, reset release) with one sequence diagram per row; §3.5 the IP-to-IP connections; §5.2 the
   registers software needs per IP (names, purpose, key fields — no offsets or bit tables); §8.2 the requirement
   table REQ-<AREA>-<NNN> with an Owner (an IP of the list, or exactly `SoC`) per row. Every number the HAS promises (§1.6
   goals and the behaviour of each IP: latencies, bounds, minimum pulse widths, values returned on an error, reset
   values software relies on) is in the text of a requirement: the test plan is written from that table only.
   Then review it yourself against the template and the diagram rules, and fix it.

2. **HDDs** — read `reference/hdd_template.md`, `reference/hdd_rules.md` and `reference/csr_generator.md` (the
   register block's real ports and behavior: never guess them; its bus behaviour is the HAS block CSR-BUS and its answer in and
   across reset the HAS block RST-BUS: cite them by label, never restate them or draw other timing for them). For each IP of the list write
   `spec/hdd_<ip>.md`: every section, in-place HAS citations (`(HAS §3.5)`) for what it takes from the HAS (no
   mapping table), a §0 row for every open HAS §8.3 issue about the IP, its §2.3 table of EVERY
   operation of the IP with one WaveDrom timing diagram per row, register details only in §6 (and the software-reset
   register in §4.3). Use sub-agents (one per IP, in parallel) when you can: give each the HAS, the three reference
   files and the IP name; it writes only its own file. Run them in the foreground and wait until every one has
   returned (with `claude -p` a background agent dies when your turn ends): never end your turn while a sub-agent
   runs, and go on only when every IP of the field "IPs with their own HDD" has its file.
   Then review each HDD with a FRESH reader (a sub-agent that did not write it) using the checklist in
   `reference/hdd_rules.md` ("Reviewing an HDD") AND every invariant of the cards the IP uses (give the reviewer
   the card files): an invariant stated neither in the HDD nor in the HAS part it refers to, or contradicted, is a
   major finding; a card or invariant ID cited in the text, or an invariant restated that the HAS already owns, is
   a minor finding. Fix the blocker / major
   findings in the HDD.

3. **Register maps** — read `reference/csr.md`. For each IP write `spec/csr/<ip>.json` (schema CsrMap in that file)
   from HAS §5 and the HDD's §4.3 / §6: every register HAS §5.2 names for the IP, offsets, fields, access, reset.

4. **Code checks** — run `scripts/check.py`. Fix every problem it prints in the document it names (a problem that
   is the HAS's goes into the HAS, then into the HDDs that depend on that part), and run it again until it prints
   0 problems or what is left needs a decision you cannot take (write those into reports/review.md).

5. **SoC review** — with a FRESH reader (a sub-agent), read the HAS, every HDD and every map together using
   `reference/soc_review.md`: contradictions between documents, budgets that do not add up, a connection two
   documents describe differently, and the invariants of the bus, reset and interrupt cards across the IPs (two IPs
   answering the same case differently, a case such as reset during a transfer described two ways), and every number
   the HAS promises that no requirement of §8.2 states, and the field table of `soc_review.md` item 5 (write it, then judge it). Hand each finding to the document that owns it and fix it there (HAS first, then
   the HDDs and maps that follow from it); at most 2 rounds of review + fix. Run `scripts/check.py` after each
   round.

6. **PDF** — run `scripts/pdf.py`. A problem it prints (a diagram that does not draw, text under 7.5 pt) goes back
   to the document: fix the diagram (split a big block diagram into views, a long timing diagram into one per
   operation) and print again.

7. **Report** — write `reports/review.md`: findings per round, what was fixed, what is left (with severity), the
   assumptions made, the cards used (and each draft card from research with its sources), and the checks' final
   output.

Do not read the Q3TUI source to understand a check: every problem `check.py` prints says what to change.

## Rules that the checks enforce

- Block diagrams are ```blocks netlists (see `reference/diagrams.md`), never D2 or Mermaid flowcharts.
- Every operation in an operations table names a figure that exists (`Figure HDD-2-7` / `HAS-2-4`).
- The HDD's ports match HAS §3.5; its §0 maps every HAS part it uses; every requirement it implements is in HAS §8.2.
- No register table outside HDD §4 / §6; every register HAS §5.2 names for an IP is in that IP's map.
- Every access type a map uses (rw, ro, rwi, w1c) is defined in HAS §1.7.
- HAS §2 "On-chip bus standard" lists the signals after a colon; every IP with registers has each of them.
- Every HDD's §0 field "Sequential logic" is True or False; False means it is not an IP (make it a sub-module).
- No rule only a requester can keep (a transfer it must not start is refused with an error or stalled, never hung).
- An HDD stays under 1.3 × its size ceiling (1,500 words for an IP without registers and state machines, else 6,000;
  diagram sources not counted); the ceiling is not a quota, shorter is right when the IP is simple; a section that is
  N/A is one line; no table of only N/A rows; no table copied from the HAS; padding is a defect.
- A bit vector an HDD builds from a register's fields (`{RX_READY, TX_EMPTY, …}`) lists them MSB first, in the map's order.
