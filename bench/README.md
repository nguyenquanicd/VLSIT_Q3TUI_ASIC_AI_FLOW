# Bytecody DV lab

The checkout lives at `~/q3-dv-lab/q3tui`. The five snapshots in `../projects` share a single Claude SDK dispatch allowance with the pilot. Each `q3tui.yaml.before-economy` preserves the source settings. The originals remain under `/home/ltthinh/working/`. The lab uses the committed Q3TUI revision; uncommitted changes to the original checkout are excluded.

## Repeatable offline checks

Run from the lab checkout:

```sh
.venv/bin/python bench/dv_pilot.py offline
.venv/bin/python -m pytest -q tests/test_dv_economy.py tests/test_dv_pilot.py
```

The offline benchmark measures characters in scoped review prompts and the per-batch writer messages, using the saved plans and six cases per batch. Shared system prompts, actual spec extracts, tool calls, answers, model output and caching are outside that measurement. The test compiles a small harness with the copied RV Timer RTL using `/tools/OSS/oss-cad-suite/bin/iverilog`. Nine APB checks must pass, and a temporary mutation of the STEP reset value must fail at the CFG0 check. These checks do not establish full functional coverage.

## Economy mode

`tb.economy: true` selects short row keys for first-pass plain test plans, uses lower effort for initial group planning and routine case writing, and removes repeated context from writer and scoped re-review prompts. The normalizer reconstructs the plan schema before checks and review. Existing cases, strict planning, repairs and semantic review retain their normal schemas. Each copied project keeps a 100% coverage goal and review enabled. The lab allows one coverage follow-up; remaining gaps require review.

`tb.register_vectors` is a separate opt-in for 16-bit address / 32-bit APB fixtures with `reset_dut`, `apb_write` and `apb_read` tasks. Supply `schemas/tb_vectors.json` keyed by test ID. For each explicitly managed directed test, provide `case_hash` from `vectors.case_hash(case)`, `rows` mapping each planned row ID to a nonempty list of `{address, expected, write?}` integers, and `witnesses` listing a row ID per planned failure mode, in order. A write is followed by a read. Supply independently reviewed expected values. The renderer owns the matching case files; the normal checks and review still run. See `sample()` for an example. No existing full test has been replaced by the nine-check smoke fixture.

## Live pilot and controls

Only `bench/dv_pilot.py live` checks subscription utilization. It runs one low-effort tool-free RV Timer planning request in a temporary directory. It checks the meter before, during long requests and after, and records results in `../logs/pilot.jsonl`. It skips if usage is unavailable, five-hour use is at least 10%, weekly use is at least 86.5%, or the lab's single reservation has been used. It cancels an active request if the meter rises by 1 five-hour point or 0.3 weekly points. Meter updates can lag. The SDK has a one-turn limit, a $0.15 estimated API cost ceiling and a 90-second timeout; these cannot guarantee a specific percentage of subscription usage. The model output is checked as data only.

The optional `llm.dispatch_ledger` reserves one slot per SDK query in SQLite **before** dispatch, including retries, with no automatic refund. Its path must be shared across the participating projects. It does not account for unrelated Claude clients or for the number of requests within a multi-turn SDK query. `llm.enforce_turns` enables the smaller of the global and stage turn limits. `llm.wait_for_reset: false` stops the automatic wait for quota renewal. Preserve the ledger through the whole experiment. Running the full automatic flow would spend the pilot reservation.
