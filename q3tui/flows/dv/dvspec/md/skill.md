---
kind: dv_spec
label: '3'
deps:
- config
gate: human
view:
- docs/dv_spec.md
---
The DV spec: the plan of the verification, before any test case. It first **reviews the spec** as a verification engineer — every point that changes a test's expected value, stimulus or observation, asked at once (spec gaps go to the spec, the testbench's own choices are recorded here) — then makes the **test plan groups** (what to test: each group with its spec features and requirements, level, checker, directed / random with the random constraints, combinations, priority, and the cells no test needs with the spec's reason) and writes the sections of its template: scope, strategy, environment architecture, components, how to write a test, how correctness is ensured. `docs/dv_spec.md` is rendered by code; its later sections (traceability spec feature → requirement → group → tests → result, the test inventory, the results, mutation and what was not verified) are filled by code as testplan, simulate and signoff run. The test plan plans each group's test cases from it. Change it with a change request (c); your template: `spec/dv_template.yaml` (docs/spec/dv-flow.md "DV spec").
