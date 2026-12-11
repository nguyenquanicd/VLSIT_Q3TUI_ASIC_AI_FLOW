# VLSIT simulation verification rules for the dv flow (from VLSIT Verification Rule v3, VER-26 to VER-35)

> **Purpose:** the simulation part of the VLSIT verification rules, as the dv flow applies them to both testbenches (plain and UVM).
> The formal rules (VER-21 to VER-25) are not part of this flow. The UVM backend also follows `tb/rules/vlsit_dut_dv_rule.md`.
> **Source:** `spec_template/VLSIT_Verification_Rule.md` of https://github.com/nguyenquanicd/VLSIT_RTL_Generator_AI_Flow.
> Where a rule needs a capability Q3TUI does not have yet, the "In Q3TUI" line says so: the rule is not claimed as met.

## 1. Test plan written for expert review

- **VER-31** Each test case gives: ID, objective, the requirement IDs (and spec clauses), the ordered stimulus or software flow, the configuration,
  the checks with their expected observations and failure conditions, and the defect it targets. Every function gets its success case and its
  error or boundary case where the spec defines one.
  *In Q3TUI:* the `testplan` step (PLAN_SYSTEM of `plain/md/prompts.md`; the verification contract for UVM); the plan is a human gate.

## 2. Bug fixes, retests and regression rounds

- **VER-26** After a fix (RTL, test, testbench, program or data), only the test(s) that exposed the bug run again, same configuration, to show the
  failure is gone. If the retest still fails, the bug stays open.
- **VER-27** A pass from before a fix that touched a file the test uses is stale, not sign-off evidence.
- **VER-28 / VER-29** Sign-off evidence comes from the last complete round of all selected tests, started after the last fix and passing
  completely. Earlier per-test runs and retests are history.
  *In Q3TUI:* the `simulate` step and the triage fix loop (`triage.py`, `plain/simulate.py`) run in rounds and read every status from the log;
  a test sent back after its fix runs in the next round.

## 3. Bug records

- **VER-32** Each failure analysis states: the test and run, the first failing check with its values, the spec clause or requirement, the root
  cause with `file:line` (RTL, testbench, program or spec), the category (`rtl_bug`, `tb_bug`, `prepare_bug`, `spec_issue`) and the fix that
  follows from the spec. An AI hypothesis is labeled as such until a human confirms it.
  *In Q3TUI:* the triage verdict (TRIAGE of `md/triage.md`).

## 4. Honesty

- **VER-34** These are integrity violations, reported, never hidden: a test that checks nothing or always passes; an expected value taken from the
  DUT output or from the RTL; a `force` / `release` / `$deposit` of a design signal to make a check pass; a check removed, weakened or masked to get
  a pass; a PASS printed without a check behind it; a log or report edited or reused from another run; a skipped, timed-out, not-run or stale test
  counted as passed; coverage numbers that do not come from the tool.

## 5. Coverage report reviewed by an engineer

- **VER-35** When the simulator supports code coverage, the final round produces a code-coverage report (simulator and version, command, DUT
  scope, per metric the covered and coverable counts), every uncovered item analyzed (reachable and needs a test, unreachable in the approved
  configuration, or excluded with the reason), reported apart from requirement coverage. A human verification engineer accepts the coverage
  level; the agent never decides that coverage is sufficient.
  *In Q3TUI:* not implemented yet — the `run` tool role has no coverage capability and the flow reports requirement coverage only. Until it
  exists, the coverage level is reported as not measured, never as met.
