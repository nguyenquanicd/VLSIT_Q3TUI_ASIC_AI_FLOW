# PPA flow

`q3tui --flow ppa` — power, performance and area of the RTL, measured by the `asic` flow (Design Compiler). Steps, tasks and the diagram: `q3tui/flows/ppa/TASKS.md`.

## Two options

- **A, reach the spec.** `ppa_target` traces the PPA requirements in the spec with the words they come from (code checks the quote). The flow works on the ones that are missed and stops when all measured ones are met. No requirement in the spec: you type targets (`fmax >= 200 MHz, area <= 850 um2`), and they are also sent to the spec step as a change request.
- **B, improve beyond the spec.** The AI looks for improvements in all three; the spec's hard requirements are limits. After each round you are asked whether to go on.

## A round

1. `ppa_propose` reads the RTL and the reports, and proposes at most five changes from `knowledge/`, each with a predicted range. You choose one or several.
2. `ppa_apply` copies the RTL, the SDC and the spec to `.q3tui/ppa/round_<n>/`, then hands off after you agree: RTL and spec changes as change requests of the flow in `handoff_flow` (default `rtl`), SDC commands into `constraints/sdc/sdc.json`, `-gate_clock` / `-retime` into the `compile` option of `asic_synth`.
3. `ppa_verify` runs the owner flow, checks the function, runs `asic` up to `asic_synth` and compares before, predicted and measured. A review gate of another flow stays yours: the step stops, says which one, and goes on at the next run.

RTL proposals keep the I/O identical in every cycle. A change of latency, interface, memory macro or power intent goes to the spec first.

**Function check.** Formality compares the RTL before with the RTL now (tool role `asic_lec`) only when every RTL change is of class `logic` (registers unchanged). The `dv` flow's tests run for every RTL change; a test that failed before the round is not counted against it. After each new synthesis `asic_lec` compares the netlist with the RTL. A proposal that adds, removes or re-loads a register counts as class `state`, whatever its method. Nothing available: the result says the function was not checked.

**Result not better.** You choose revert or keep. An unattended run (auto-answer) reverts by itself when the function is wrong, the result is worse or brings nothing, or a requirement was changed; a mixed result is kept and said. A revert is refused when `src/rtl/` was edited after the measurement. It also takes back what the owner flow decided in the round: its requirements (`structured_spec.json`), its questions and answers. A round that changed a requirement is always asked about, by requirement id, even when the numbers are better.

**RTL edited from outside.** While proposals wait for your choice, or before they are sent, an edit of `src/rtl/` withdraws the question; the baseline is measured again and new proposals are made.

**After a result.** After a revert the next proposals get the round's prediction and measurement, with the points and tests that failed, and must state the lesson. The same method on the same module may come back once, and only when the proposal says what is different (`differs`). `max_rounds` (default 3) bounds the kept rounds per baseline, `max_retries` (default 2) the new tries in a row after a revert; then the design stays at the last RTL that kept its function, and the reason is shown.

## Limits

- Power comes from the tool's default activity (no SAIF): compare it between rounds only.
- The numbers are of synthesis, before place and route.
- A target frequency above the SDC clock cannot be judged well: Design Compiler stops optimizing once the SDC is met. The baseline warns about it.
- The combined prediction multiplies the effects of the chosen proposals.

## Files

`schemas/ppa_target.json`, `ppa_baseline.json`, `ppa_proposals.json`, `ppa_apply.json`, `ppa_result.json`, `ppa_rounds.json` (every finished round), `ppa_tasks.json`; `reports/ppa_summary.md`. (`ppa_plan.json` / `ppa_report.json` belong to the fpga flow's `ppa_optimize`.)

## Knowledge

33 methods in `knowledge/methods/<id>.md`, listed in `knowledge/index.md` with class and owner. `knowledge/ppa_methods.html` shows the same methods with diagrams, in English (default) or Vietnamese. `tests/test_ppa.py` checks that the three name the same methods.

## TUI

Each step shows its own work; **Tasks** is on all of them.

| Step | Tabs |
|---|---|
| `ppa_target` | **Targets**: the requirements found in the spec, with their quotes |
| `ppa_baseline` | **Baseline**: the measured design, its critical path, clocks and library |
| `ppa_propose` | **Proposals** of every round: predicted change, risk, code before and after, what became of them; a round without proposals says why |
| `ppa_apply` | **Changes** of every round: what went to which owner, and the RTL diff |
| `ppa_verify` | **PPA**: pick `Overall` (original RTL against now) or a round (before, predicted, measured). Each card plots its metric (Oy) over time (Ox: original RTL, the rounds in order, now) with the predicted range and the target. Then pick a card (that metric over the rounds) or a check of the round (RTL, Formality, dv, synthesis, LEC, result): its detail opens below. Click, or Tab and Enter; ← → go through the rounds. An open question is answered from the page. **Function check** and **Rounds**: every round |
