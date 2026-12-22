---
kind: spec_pdf
label: '3'
deps:
- spec
gate: none
---
The spec as PDF in docs/ (one per Markdown document in spec/: has.md + every hdd_<ip>.md with the v2 template, spec.md otherwise),
laid out by Typst as a datasheet: a cover page (document ID, title, status, version and the document-control fields of
the first section), contents with page numbers, header `DOC-ID | module` / `Version | Status`, footer
`Internal / Confidential` / `Page X of Y`, a new page per chapter, IDs never broken across lines, table headers repeated.
Code only, no LLM. Diagrams by fence: ```blocks block diagrams (a netlist laid out by ELK: pins on the module
border, port names inside the blocks, buses thick, width slashes, line jumps; an editable copy in docs/drawio/), ```d2 block diagrams (D2, ELK layout; classes `compute`, `interconnect`, `memory`,
`clockreset`, `irq` for blocks, `irq-line`, `clock-line` for connections; option `diagram_style`: `vendor` (default:
grey boxes, one accent for `compute`, black wires, IOs as plain signal names, a connection whose label has a width or a
bus protocol drawn heavier, container names top left, as in vendor TRMs) or `color` (a fill per class, IOs as ovals)), ```mermaid state machines and sequences,
```wavedrom timing diagrams (cycle labels T0…Tn, widened until every data label fits) and bit fields. A diagram goes on a landscape page when it is wide or its text would be
under 7.5 pt; text still under 7.5 pt, or a diagram that does not draw (printed as its source with the error), is a
warning. Code adds figures: a visual memory map under a table with `Base address` / `End address` columns, coloured
cells in a table whose caption says "pipeline", and the register appendix from spec/csr/<ip>.json (every map's summary
in has.md). Needs Node.js; the renderer installs itself once into $Q3TUI_HOME/pdf/ (npm packages with the DejaVu fonts,
Typst and D2 from their releases, a headless Chromium for Mermaid; Q3TUI_TYPST, Q3TUI_D2, Q3TUI_CHROME use yours).
After §0 code adds a Conventions page (notation, register field types when there is a register map, the key to
timing diagrams when there is one); every WaveDrom timing diagram numbers its clock cycles from 0.
