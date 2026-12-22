---
name: spec_v2
title: Spec v2 — intent → HAS → one HDD per IP → requirements → configuration → PDF
version: 1
session: fresh
gap_targets:
  spec_gap: spec
  req_gap: parse
  arch_gap: config
steps:
- spec
- hdd
- csr
- soc_review
- parse
- config
- pdf
---
The spec flow with the hw_spec_template_v2 documents: `spec` writes the HAS (`spec/has.md`, §0–§8; at SoC level for a
SoC), whose field "IPs with their own HDD" names the IPs that get a Hardware Detailed Design; `hdd` writes one per IP
(`spec/hdd_<ip>.md`, §0–§10), the IPs at once, checked by code and a reviewer, and afterwards patches only the IPs a
change affects; `csr` drafts one register map per IP (`spec/csr/<ip>.json`, the registers' single source of truth);
`soc_review` checks that the HAS, the HDDs and the maps agree and hands what does not back to its owner; `parse` and
`config` are the spec flow's (requirements from HAS §8.2, modules from each HDD's §1.3); `pdf` prints every document
to `docs/`. Human gates: 0 (spec) and 1 (parse); `hdd` and `config` sign themselves unless a blocking question is open.
