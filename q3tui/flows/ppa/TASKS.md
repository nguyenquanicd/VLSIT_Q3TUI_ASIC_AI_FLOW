# PPA flow — Workflow → Step → Task

```
q3tui/flows/ppa/                 workflow: FLOW.md, addon.py, panels.py, lib/ (shared)
  tasks/                         tasks of the whole workflow: any step calls the ones it needs
    ask_user/  trace_spec/  check_synth/  measure/  analyze_rtl/  suggest/  handoff/  check_function/  restore/  summary/
  ppa_target/ ppa_baseline/ ppa_propose/ ppa_apply/ ppa_verify/      step: md/skill.md, step.py (declares `tasks = (...)`, the call order)
  knowledge/                     index.md (always given to the LLM), methods/<id>.md (the LLM opens what it needs), ppa_methods.html (for people, EN / VI)
```

## Flow

```
ppa_target ─→ ppa_baseline ─→ ppa_propose ─→ ppa_apply ─→ ppa_verify ─┬─ met / you stop / max_rounds or max_retries spent → done
                  │                ↑             │            │       │
                  └→ asic flow     │             └→ rtl, spec,└→ rtl, dv, asic
                                   │                SDC, option       │
                                   └── next round, learns from this ──┘  (after a revert, or option A not met yet)
```

| Step | Tasks called | You decide |
|---|---|---|
| `ppa_target` | ask_user, trace_spec, handoff | Option A (reach the spec) or B (improve further); enter the targets when the spec has no numbers |
| `ppa_baseline` | check_synth, ask_user, handoff, measure | Run the `asic` flow here or run it yourself |
| `ppa_propose` | analyze_rtl, suggest, ask_user | Choose the proposals |
| `ppa_apply` | ask_user, restore, handoff | Send and run here / send only / do not send |
| `ppa_verify` | handoff, check_function, check_synth, measure, ask_user, restore, summary | Result not better: revert or keep (unattended: reverted by itself, except `mixed`); option B: another round or not |

## Task

| Task | What it does | LLM |
|---|---|---|
| `ask_user` | One blocking question with a pick list, asked once per decision. Unattended, it takes the safe answer and says so | no |
| `trace_spec` | The PPA requirements in the spec, with the quote. Code checks that the quote is really in the spec and converts the units | yes, read-only |
| `check_synth` | Is there a synthesis of exactly this RTL (sha of the RTL, state of `asic_synth`) | no |
| `measure` | Fmax, area and power from `schemas/asic_synth.json` against the targets | no |
| `analyze_rtl` | Which RTL lines cost PPA, with evidence. Code drops a finding whose file:line does not exist | yes, read-only |
| `suggest` | Proposals from `knowledge/`, with predicted ranges. Code checks the method, module and SDC; a reverted proposal may be tried once more, only when it says what is different (`differs`) | yes, read-only |
| `handoff` | Change requests for rtl / spec, SDC commands, the compile option; runs another flow inside the step | no |
| `check_function` | Formality on the RTL before and after when only logic changed; then the `dv` flow's tests; after synthesis, LEC of the netlist against the RTL | no |
| `restore` | A copy before each round (RTL, SDC, spec, the owner flow's requirements and decisions); put back when the round is reverted (your choice, or by itself when unattended), refused when the RTL was edited after the measurement | no |
| `summary` | `reports/ppa_summary.md`: before, predicted, measured, round by round | no |
