---
label: "3"
title: Proposals
deps: [ppa_baseline]
options:
  max_rounds: 3        # kept rounds of change and measurement per baseline
  max_retries: 2       # new tries in a row after a reverted round
view: [schemas/ppa_proposals.json]
---
Reads the RTL and the reports, proposes changes with a predicted range, and asks you which to apply.
