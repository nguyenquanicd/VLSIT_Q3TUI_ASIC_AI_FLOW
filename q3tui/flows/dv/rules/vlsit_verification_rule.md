# VLSIT simulation verification rules for the dv flow (from VLSIT Verification Rule v3, VER-26 to VER-41)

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

- **VER-26** After a bug is fixed (in the RTL, the test, the testbench, the program or the data), rerun only the test(s) that exposed the bug,
  with the same seed and configuration, to show that the failure is gone. Do not run the regression after a fix. Record the bug, the failing
  run, the fix, the retest run and its result. If the retest still fails, the bug stays open.
- **VER-27** After a retest passes, continue with the plan: write and run the next planned tests in plan order. Tests that passed before a fix
  are not rerun at that point; their earlier PASS is `stale` when the fix touched a file they use. A stale PASS is not sign-off evidence.
- **VER-28** Run the full regression, meaning every selected test of the plan, once, only after every selected test has been written and run
  at least once and every known bug has a passing retest. The regression has a round number and its own runs.
- **VER-29** When the regression finds a failure, analyze it (VER-32), fix it, retest only the failing test (VER-26), and let the other tests
  of the round run to the end; finish any plan work left, then run the full regression again as the next round. Never start a full regression
  after each fix. Sign-off evidence comes only from the last full regression round, which starts after the last fix and passes completely.
  Earlier per-test runs and retests are history, not sign-off evidence.
  *In Q3TUI:* partly. The `simulate` step and the triage fix loop (`triage.py`, `plain/simulate.py`) run in rounds and read every status from
  the log, and the tests that failed before run first in the next round. But every round runs every selected test again, so after each fix
  the whole selection runs (VER-26 to VER-28 are not met for the test selection), and a test that fails again after its fix stops the
  other tests of the round (VER-29). Sign-off from the last complete round after the last fix is met: every round is complete.

## 3. Bug records

- **VER-32** Each failure analysis states: the test and run, the first failing check with its values, the spec clause or requirement, the root
  cause with `file:line` (RTL, testbench, program or spec), the category (`rtl_bug`, `tb_bug`, `prepare_bug`, `spec_issue`) and the fix that
  follows from the spec. An AI hypothesis is labeled as such until a human confirms it.
  *In Q3TUI:* the triage verdict (TRIAGE of `md/triage.md`).

## 4. Independent model

- **VER-36** Every testbench contains at least one self-written verification model, derived from the specification or the protocol standard, that
  computes the expected behavior and is compared with the DUT. Every DUT interface and every end-to-end function is covered by such a model. An
  expected value calculated from the specification stays valid for a directed check, but does not replace the model of that interface or
  function. Two RTL designs, or two instances of one design, that only exchange traffic with each other are not verification.
  *In Q3TUI:* plain: the model in `tb_top.sv` (WRITE_SYSTEM of `plain/md/prompts.md`); UVM: the scoreboard rules of the contract. Code does not
  check that every interface has a model: you review it.
- **VER-37** The model shares nothing with the design: no RTL of the DUT or its peer instantiated, included, copied or translated, and no internal
  DUT signal read to form an expected value.
  *In Q3TUI:* met by construction for the authoring stages, which never see the RTL (`deny_dirs`).
- **VER-38** When the model and the RTL differ and the specification does not clearly decide which side is right, both stay unchanged. The user gets
  the first difference, the behavior of each side, the arguments for each side, and the change and impact of fixing the RTL, fixing the model or
  clarifying the specification, and chooses.
  *In Q3TUI:* the triage verdicts `spec_issue` and `unsure` (a question with options). An unattended run takes the default of the question: that
  answer is not an engineer's decision: the plain testbench's `reports/dv_test_results.md` lists it as not confirmed until you answer it yourself.

### Official model of an external device

- **VER-39** Before a model of an external device that the DUT connects to (flash, RAM, camera sensor, PHY, codec) is written, the simulation model of its
  manufacturer, or of the body that owns the standard, is searched: part number, sources, dates and result are recorded. A self-written device model is
  used only when no official model is found or usable, with the reason.
  *In Q3TUI:* you search: no stage has network access. The `testplan` step asks for the part and its official model (a `design_choice` question); without an
  answer the testbench uses a self-written device model, and that default is not a finding that no official model exists.
- **VER-40** A usable official model is the device the DUT talks to: unmodified, its timing checks enabled, the speed grade and configuration of the target
  part. It does not replace the self-written model of VER-36, which still judges the DUT. A deviation of the official model from a clear datasheet is reported to
  you, never edited away; when the datasheet is not clear, VER-38 applies.
  *In Q3TUI:* plain: put the files in `src/tb/models/` before the `tb` step; `tb_top.sv` includes and instantiates them (WRITE_SYSTEM), and the stages may write
  only their own files. A model added later needs a `[tb:top]` change request. Verilator ignores timing checks (`specify`): use a simulator that has them. UVM: not implemented.
- **VER-41** No third-party model is downloaded, and none is put into a repository or a delivery, without your agreement and a license that allows it. Source, version,
  license and redistribution status are recorded.
  *In Q3TUI:* nothing is downloaded. You record the license; when it does not allow redistribution, add `src/tb/models/` to the project's `.gitignore`.

## 5. Honesty

- **VER-34** These are integrity violations, reported, never hidden: a test that checks nothing or always passes; an expected value taken from the
  DUT output or from the RTL; a `force` / `release` / `$deposit` of a design signal to make a check pass; a check removed, weakened or masked to get
  a pass; a PASS printed without a check behind it; a log or report edited or reused from another run; a skipped, timed-out, not-run or stale test
  counted as passed; coverage numbers that do not come from the tool.

## 6. Coverage report reviewed by an engineer

- **VER-35** When the simulator supports code coverage, the final round produces a code-coverage report (simulator and version, command, DUT
  scope, per metric the covered and coverable counts), every uncovered item analyzed (reachable and needs a test, unreachable in the approved
  configuration, or excluded with the reason), reported apart from requirement coverage. A human verification engineer accepts the coverage
  level; the agent never decides that coverage is sufficient.
  *In Q3TUI:* not implemented yet — the `run` tool role has no coverage capability and the flow reports requirement coverage only. Until it
  exists, the coverage level is reported as not measured, never as met.
