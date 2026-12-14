# Better RTL without changing the flow

Five practices that raise the quality of the RTL Q3TUI generates. None of them changes a flow, a step or the Q3TUI code: each one
is an input you give the project, a setting, or a check you run on the result. Start with the one that fits the defects you see.

| # | Practice | What you add | Where |
|---|---|---|---|
| 1 | Give the flow a complete spec | A spec written and reviewed before `q3tui run --spec` | your spec document |
| 2 | Add the project's quality rules | `config/rtl_rules.md` from the template | [`docs/templates/rtl_rules.md`](../templates/rtl_rules.md) |
| 3 | Reuse verified RTL | `q3tui import <folder> --kind rtl` | your verified blocks |
| 4 | Run the quality gate on the result | `scripts/quality_gate.py` and its `/change` lines | [`scripts/quality_gate.py`](../../scripts/quality_gate.py) |
| 5 | Keep the reviews that find bugs | `pipeline.gate_modes` | [`docs/templates/q3tui.quality.yaml`](../templates/q3tui.quality.yaml) |

## Measure

Compare runs on the same IPs before and after a change, with the numbers the tools already write:

- **Quality:** `reports/quality_gate.json` (practice 4): rule, lint and synthesis findings, findings per 1000 lines, cells. Also the
  number of `rtl_bug` verdicts of the dv triage and the tests that pass on their first run (`reports/dv_test_results.md`).
- **Cost and time:** `q3tui stats` (tokens and cost per step and stage, LLM time, step wall time; `.q3tui/stats.jsonl`).

`scripts/kpi_report.py` puts these numbers of several projects in one table, and with `--baseline` shows the change of each against an
earlier run (it reads only what the runs wrote):

```sh
uv run python scripts/kpi_report.py ipA ipB ipC --json kpi_before.json          # before a change
uv run python scripts/kpi_report.py ipA ipB ipC --baseline kpi_before.json --out kpi.md   # after it
```

## 1. Give the flow a complete spec

Most RTL defects come from what the spec leaves open: the generator guesses, the testbench guesses differently, and the triage rounds
spend tokens to settle it. Write the spec first, then start the flow at `parse`:

```sh
q3tui run --spec spec/my_ip_spec.md
```

The spec gives, for every module: the ports with width and timing, the function per cycle (a table or WaveDrom waveform for each
interface protocol), the FSMs with every state and transition, the priority of events that happen in the same cycle, the behavior at
every limit (full, empty, overflow, wrap), every error and its response, and the register table with reset values (the CSR workbook).
The VLSIT skills `vlsit-asic-ip-microspec` (writes a spec in this form) and `vlsit-ip-spec-review` (finds what is missing or
ambiguous) do this outside Q3TUI; answer every review finding before the run.

## 2. Add the project's quality rules

Q3TUI's default rules cover style, naming and synthesis. The template adds ten functional rules (`QLT-01` to `QLT-10`) for the defects
generated RTL often has: stubs, handshakes that change data, unstated same-cycle priorities, silent overflow, unreachable FSM
states, dropped errors, constant outputs, zero reset values.

```sh
cp docs/templates/rtl_rules.md <project>/config/rtl_rules.md
```

Copy it before the `rtl` step runs: the project's rule file is read first by the generator and the style judge
([rtl-flow.md, "Rules"](../spec/rtl-flow.md)); changing it after the RTL exists makes the RTL stale and the modules are generated again.
Remove the rules that do not fit the IP. These rules are guidance for the LLM; the quality gate and the simulation catch what breaks them.

## 3. Reuse verified RTL

A block that already passed verification (a FIFO, a synchronizer, an arbiter, a bus bridge) is better than a new one. Import it before
the run and name it in the spec as a provided module:

```sh
q3tui import path/to/verified_rtl --kind rtl
```

The import checks the files against the flow's RTL rules and updates what does not follow them, so prefer blocks that already follow the
VLSIT RTL rules (for example the `common_rtl/` library of the VLSIT skills repository). Fewer generated lines mean fewer bugs and fewer tokens.

## 4. Run the quality gate on the result

`scripts/quality_gate.py` reads the project's RTL (`src/rtl/filelist.f`) and changes nothing. It runs Q3TUI's own rule checker,
Verilator lint (`-Wall`) and a Yosys + slang elaboration that reports combinational loops (and the latches an incomplete `always_comb`
makes), driver conflicts and the cell count. Verilator and Yosys come from oss-cad-suite (`source <oss-cad-suite>/environment`); a
missing tool is skipped and said so.

```sh
uv run python scripts/quality_gate.py <project> [--top <module>] [--profile default|project]
```

It writes `reports/quality_gate.md` (findings and KPIs), `reports/quality_gate.json` (KPIs for comparing runs) and
`reports/quality_gate_changes.txt`: one `/change rtl [rtl:<module>] ...` line per module with findings. Paste a line into the Q3TUI chat
to queue it as a change request for the `rtl` step; the flow fixes it its normal way (update, not re-run). Review the lines first: a lint
warning the spec justifies (an unused bit of a standard bus) needs a comment (QLT-10), not a change.

## 5. Keep the reviews that find bugs

Two reviews decide most of the quality: the requirements (`parse`, what the RTL and the tests are built from) and the test plan
(`testplan`, VER-31: a test that targets no defect finds none). Keep both as human gates and let the others approve themselves:

```yaml
pipeline:
  gate_modes:
    parse: human
    testplan: human
```

Do not run a quality run with `--yes`, `auto_approve` or `auto_answer`: they approve these gates too.
