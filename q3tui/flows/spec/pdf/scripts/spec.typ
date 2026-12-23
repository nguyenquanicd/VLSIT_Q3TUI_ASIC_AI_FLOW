// Q3TUI spec PDF layout (step `pdf`): render.mjs turns a spec's Markdown into a document tree (JSON) and its diagrams
// into SVG; this file lays the tree out as a datasheet. typst compile --input data=<tree.json> spec.typ out.pdf
// Tree: {title: {name, kind}, meta: {docid, version, status, owner, reviewers, date, ip}, module, fields: [[key, inline]],
//        blocks: [h | p | caption | table | fig | landscape | memmap | code | error | list | quote | hr]}

#let doc = json(sys.inputs.at("data"))
#let meta = doc.meta
#let ink = rgb("#1d3557")
#let muted = rgb("#555b66")
#let rule = rgb("#8a8f98")
// feedback palette: (fill, stroke) per role
#let pal = (
  compute: (rgb("#E8F1FA"), rgb("#2B5B84")), interconnect: (rgb("#F1F5F9"), rgb("#475569")),
  memory: (rgb("#FEF6E4"), rgb("#B7791F")), clockreset: (rgb("#EDF7ED"), rgb("#2F855A")),
  irq: (rgb("#F5F3FF"), rgb("#6D28D9")), reserved: (rgb("#FFFFFF"), rgb("#94A3B8")),
)
#let grid-fills = (rgb("#E8F1FA"), rgb("#EDF7ED"), rgb("#FEF6E4"), rgb("#F5F3FF"), rgb("#FDECEC"), rgb("#E6FFFA"),
  rgb("#FFF3E0"), rgb("#F1F5F9"))

#let title = doc.title.name
#let kind = doc.title.kind
#let docid = meta.at("docid", default: "")
#let version = meta.at("version", default: "")
#let status = meta.at("status", default: "Draft")
#let left-head = (docid, doc.module).filter(x => x != "" and x != none).join("  |  ")
#let right-head = (if version != "" { "Version " + version } else { "" }, status).filter(x => x != "").join("  |  ")

#set document(title: title + if kind != "" { " — " + kind } else { "" }, author: meta.at("owner", default: ""))
#set text(font: "DejaVu Sans", size: 9pt, lang: "en", hyphenate: auto)
#set par(leading: 0.6em, spacing: 0.95em, justify: false)
#show raw: set text(font: "DejaVu Sans Mono", size: 0.92em)
#show raw.where(block: false): it => box(fill: rgb("#eef1f4"), inset: (x: 1.5pt), outset: (y: 1.5pt), radius: 1.5pt, it)
// identifiers never break across lines: REF-001, FEAT-001, REQ-FUNC-001, OI-009, CC-01, HDD-3-2
#show regex("\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-[0-9]+[a-z]?\b"): it => box(it)
#show link: set text(fill: ink)

#set page(
  paper: "a4",
  margin: (x: 18mm, top: 22mm, bottom: 20mm),
  header: context {
    set text(7.5pt, fill: muted)
    stack(spacing: 3pt, grid(columns: (1fr, auto), align: (left, right), left-head, right-head),
      line(length: 100%, stroke: 0.5pt + rule))
  },
  footer: context {
    set text(7.5pt, fill: muted)
    stack(spacing: 3pt, line(length: 100%, stroke: 0.5pt + rule),
      grid(columns: (1fr, auto), align: (left, right), [Internal / Confidential],
        [Page #counter(page).display() of #counter(page).final().first()]))
  },
)

#set heading(numbering: none)
#let on-own-page = state("on-own-page", false) // (a landscape page: its chapter heading needs no page break)
#show heading: it => {
  let size = (15pt, 12pt, 10.5pt, 9.5pt).at(calc.min(it.level, 4) - 1)
  if it.level == 1 { context if not on-own-page.get() { pagebreak(weak: true) } }
  block(sticky: true, width: 100%, above: if it.level == 1 { 0pt } else { 1.3em }, below: 0.7em,
    stroke: if it.level == 1 { (bottom: 1pt + ink) } else { none }, inset: if it.level == 1 { (bottom: 4pt) } else { 0pt },
    text(size: size, weight: "bold", fill: ink, it.body))
}

// -- inline and blocks ---------------------------------------------------------------------------------------------
#let inl(xs) = {
  if xs == none { return [] }
  for x in xs {
    if type(x) == str { x }
    else if x.t == "b" { strong(inl(x.c)) }
    else if x.t == "i" { emph(inl(x.c)) }
    else if x.t == "s" { strike(inl(x.c)) }
    else if x.t == "code" { raw(x.v) }
    else if x.t == "a" { link(x.href, inl(x.c)) }
    else if x.t == "sup" { super(x.v) }
    else if x.t == "supc" { super(inl(x.c)) }
    else if x.t == "br" { linebreak() }
  }
}

#let cap(c) = if c != none {
  block(above: 5pt, below: 0pt, width: 100%, align(center, text(8.3pt, style: "italic", fill: rgb("#333"), inl(c))))
}

#let align-of(a) = if a == "right" { right } else if a == "center" { center } else { left }

#let tbl(b) = {
  let n = b.head.len()
  let k = b.at("kind", default: "")
  let headless = b.head.all(c => c.len() == 0)
  let al = b.at("align", default: ()).map(align-of)
  let widths = b.at("widths", default: none)
  let cells = b.rows.map(r => r.map(c => inl(c))).join()
  if cells == none { cells = () }
  let t = {
    set text(8pt)
    set par(leading: 0.5em)
    table(
      columns: if k == "fields" { (auto, 1fr) } else if widths != none { widths.map(w => w * 1fr) } else { n },
      stroke: 0.5pt + rule,
      inset: (x: 4pt, y: 3.2pt),
      align: (x, y) => (if x < al.len() { al.at(x) } else { left }) + top,
      fill: (x, y) => {
        let row = if headless { y } else { y - 1 }
        if not headless and y == 0 { rgb("#e3e9f1") }
        else if k == "fields" and x == 0 { rgb("#f1f5f9") }
        else if k == "pipeline" and row >= 0 and row < b.fills.len() and b.fills.at(row).at(x, default: none) != none {
          grid-fills.at(b.fills.at(row).at(x))
        } else if calc.odd(row) { rgb("#f7f9fb") }
      },
      ..(if headless { () } else { (table.header(..b.head.map(c => text(weight: "bold", inl(c)))),) }),
      ..cells,
    )
  }
  block(breakable: b.rows.len() > 12, width: 100%, above: 8pt, below: 14pt, t + cap(b.at("caption", default: none)))
}

#let fig(b) = block(breakable: false, width: 100%, above: 10pt, below: 14pt, {
  align(center, image(b.src, width: b.width * 1pt))
  cap(b.at("caption", default: none))
})

#let memmap(b) = block(breakable: false, width: 100%, above: 10pt, below: 14pt, {
  align(center, box(width: 86%, {
    set text(7.6pt)
    grid(columns: (auto, 1fr, 30%), column-gutter: 6pt, row-gutter: 5pt,
      ..b.rows.map(r => {
        let (f, s) = pal.at(r.cls)
        (
          box(height: 3.2em, inset: (y: 1pt), stack(dir: ttb, raw(r.end), v(1fr), raw(r.base))),
          rect(width: 100%, height: 3.2em, fill: f, stroke: (paint: s, thickness: 0.8pt, dash: if r.cls == "reserved" { "dashed" } else { none }),
            align(center + horizon, [#strong(r.name)#if r.size != "" [ (#r.size)]])),
          align(left + horizon, text(fill: muted, r.target)),
        )
      }).join())
  }))
  cap(b.at("caption", default: none))
})

#let code(b) = block(width: 100%, above: 8pt, below: 14pt, {
  block(width: 100%, breakable: true, fill: rgb("#f6f8fa"), stroke: 0.5pt + rgb("#d8dde3"), inset: 6pt, radius: 2pt, {
    set text(7.6pt)
    raw(b.v, lang: if b.lang != "" { b.lang } else { none }, block: true)
  })
  cap(b.at("caption", default: none))
})

#let error(b) = block(width: 100%, above: 8pt, below: 14pt, {
  block(width: 100%, breakable: true, stroke: 0.8pt + rgb("#c0392b"), inset: 6pt, {
    text(fill: rgb("#c0392b"), size: 8.5pt, b.what)
    v(4pt)
    set text(7.4pt)
    raw(b.v, block: true)
  })
  cap(b.at("caption", default: none))
})

#let blocks(bs) = {
  for b in bs {
    if b.t == "h" { heading(level: b.level, inl(b.c)) }
    else if b.t == "p" { inl(b.c); parbreak() }
    else if b.t == "caption" { cap(b.c) }
    else if b.t == "table" { tbl(b) }
    else if b.t == "fig" { fig(b) }
    else if b.t == "landscape" { page(flipped: true, { on-own-page.update(true); blocks(b.blocks); on-own-page.update(false) }) }
    else if b.t == "memmap" { memmap(b) }
    else if b.t == "code" { code(b) }
    else if b.t == "error" { error(b) }
    else if b.t == "list" {
      if b.ordered { enum(start: b.start, ..b.items.map(it => blocks(it))) } else { list(..b.items.map(it => blocks(it))) }
    }
    else if b.t == "quote" { block(stroke: (left: 2pt + rgb("#9aa5b1")), inset: (left: 8pt, y: 2pt), blocks(b.blocks)) }
    else if b.t == "hr" { line(length: 100%, stroke: 0.5pt + rule) }
  }
}

// -- cover page ----------------------------------------------------------------------------------------------------
#let badge-fill = {
  let s = lower(status)
  if s.starts-with("d3") or s.contains("final") { rgb("#2F855A") }
  else if s.starts-with("d2") { rgb("#0F766E") }
  else if s.starts-with("d1") { rgb("#2B5B84") }
  else { rgb("#B7791F") }
}

#page(header: none, footer: none, margin: (x: 24mm, top: 26mm, bottom: 22mm))[
  #set par(spacing: 0pt)
  #grid(columns: (1fr, auto), text(8pt, fill: muted)[Internal / Confidential], text(8pt, fill: muted, docid))
  #v(1fr)
  #text(11pt, weight: "bold", fill: ink, upper(if kind != "" { kind } else { "Specification" }))
  #v(10pt)
  #text(23pt, weight: "bold", fill: rgb("#111"), title)
  #v(14pt)
  #box(fill: badge-fill, inset: (x: 9pt, y: 5pt), radius: 3pt, text(9pt, weight: "bold", fill: white, upper(status)))
  #if version != "" { h(8pt); text(10pt, fill: muted)[Version #version] }
  #v(22pt)
  #line(length: 100%, stroke: 1pt + ink)
  #v(10pt)
  #if doc.at("fields", default: none) != none {
    set text(8.5pt)
    set par(leading: 0.5em)
    table(columns: (32%, 1fr), stroke: none, inset: (x: 0pt, y: 4pt),
      ..doc.fields.map(((k, v)) => (text(weight: "bold", fill: muted, k), inl(v))).join())
  }
  #v(1fr)
  #line(length: 100%, stroke: 0.5pt + rule)
  #v(6pt)
  #grid(columns: (1fr, auto), text(8pt, fill: muted, left-head), text(8pt, fill: muted, meta.at("date", default: "")))
]

// -- contents --------------------------------------------------------------------------------------------------------
#show outline.entry.where(level: 1): it => { v(5pt, weak: true); strong(it) }
#page[
  #text(15pt, weight: "bold", fill: ink)[Contents]
  #v(8pt)
  #set text(8.8pt)
  #outline(title: none, depth: 3, indent: 1.2em)
]

#blocks(doc.blocks)
