# Changelog

## Unreleased

- RTL rules: HIE-02 of the companion skills: the IP top holds connections and instances only. The spec stage gives the logic an owning child module; the `rtl` step
  reports logic found in the top (`flows/rtl/lib/top_check.py`, `top_logic` in `synth_report.json`) as a warning, without a fix round. Existing hierarchies are kept.
- dv flow: VER-36 to VER-38: a self-written model derived from the spec for every DUT interface and function; a model / RTL difference the spec does not
  decide changes neither side and becomes a question with the arguments for each side.
- dv flow: VER-39 to VER-41: for an external device the plan asks for the official model of its manufacturer; the plain testbench includes the files you put in
  `src/tb/models/`, unmodified, beside the self-written model that judges the DUT.
- TUI: closing the Settings dialog (or leaving the TUI from it) while a provider's model list was still on its way could crash the TUI.
- Spec template: error injection for silicon tests and clock / reset monitors in the security and safety section (N/A without an ASIL target).
- Tests: the tool reports of `tests/data/` that were never committed are back (`tests/data/README.md`): nextpnr / Yosys logs
  recorded from a small design, and Design Compiler, Formality, Vivado, Quartus and VC Static reports written by hand in the tools'
  formats. All tests pass; `tests/known_failures.txt` is empty.
- Rule checker: a variable declared in a function or task is a local, not a module signal: no `w_` / `reg_` prefix asked for it
  (N-SIG); the two-state and length checks still apply.
- `scripts/kpi_report.py`: the KPI table of projects (tokens, cost, time, quality-gate findings, tests, triage) with the change against a
  baseline.
- Tests: the filelist / parse / adapter tests use a fixture in `tests/data/sync_fifo` (the `examples/sync_fifo` they read was never
  committed); `tests/known_failures.txt` is down to 48, all waiting for the recorded tool reports of `tests/data/`, whose `*.log` files
  are no longer ignored.
- CI: `.github/workflows/tests.yml` runs the test suite on Linux for pull requests and pushes to main; it fails only on a failure
  not listed in `tests/known_failures.txt` (`scripts/ci_check_failures.py`).
- Verification rules: VER-26..29 written in full (retest only the failing test, go on with the plan, one full regression when the plan
  is done, never a regression after each fix); the "In Q3TUI" line and docs/spec/dv-flow.md now say the simulate step still runs
  every selected test in each round.
- RTL quality without a flow change (docs/guides/rtl-quality.md): `scripts/quality_gate.py` (Q3TUI's rule checker, Verilator
  lint, Yosys + slang loops / drivers / cells; KPIs in reports/quality_gate.json and `/change rtl` lines to paste), the project
  quality-rule template `docs/templates/rtl_rules.md` (QLT-01..10, copied to `config/rtl_rules.md`) and the gate template
  `docs/templates/q3tui.quality.yaml` (parse and testplan reviewed by you).
- Tools: preset `oss` (`q3tui tools init --preset oss`): Verilator 5 for `lint`, `sim` (`--binary --timing`) and `run`, from oss-cad-suite;
  no `synth` or `wave` role.
- RTL rules: COM-13 / P37 (R12 in the project rule file): a signal of one `always_ff` / `always_comb` is assigned by one `if` / `else if`
  chain or one `case`, never by several independent statements; checked by code (`flows/rtl/lib/single_assign.py`) in both profiles.
- RTL rules: `rtl_rule_default.md` updated to the VLSIT RTL Design Rule of the companion skills (v3: SCP-03, NAM-09/10, TYP-06/07, ENM-06,
  COM-07..12, PAR-04, P30..P36). The default profile of `rules_check.py` checks P30, P31, P32 and P36 by code; the enum-ternary check is renamed
  ENM-06 → ENM-CAST (ENM-06 is now a VLSIT rule). The generator template no longer writes `` `default_nettype ``. Existing projects re-check
  their modules on the next run.
- Spec template: compact FSM diagrams, combinational depth target (PPA-001a), source column in 14.2, module specifications (14.4) with
  dashed function blocks.
- dv flow: `flows/dv/rules/vlsit_verification_rule.md` (VER-26..35, simulation part) and its points in the test plan, testbench and triage
  prompts. The code-coverage report (VER-35) is not implemented yet.

## 0.1.0 — 2026-10 (Beta)

- Spec flow (spec → parse → config), rtl flow, dv flow, sanity, fpga and asic flows.
- TUI, CLI and assistant with the same actions; `q3tui auto` runs the whole chain unattended.
- Release notes of the DUT-DV UVM backend: [docs/RELEASE_NOTES_DUT_DV.md](docs/RELEASE_NOTES_DUT_DV.md).
