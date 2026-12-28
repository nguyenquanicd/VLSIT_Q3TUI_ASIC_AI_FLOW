# The DV flow (`flows/dv/`)

Design verification on its own: a testbench built from the spec, the requirements and the configuration, never from the RTL (the RTL is a black box DUT until the
testbench is compiled with it). Pick it with `pipeline.flow: dv`. Its front half reuses the [spec flow](spec-flow.md)'s steps (spec, parse, config: code in
`flows/spec/`); `testplan`, `tb`, `prepare`, `simulate` and `signoff` are the flow's own (`flows/dv/<step>/`). The DV work comes from the `tb_env_dev_taidao` branch (the UVM testbench
and the `axi4_sram_ctrl` example).

```text
spec ─► parse ─► config ─► testplan ─► tb ─► prepare ─► simulate ─► signoff
 human   human     auto      human     auto    auto       auto       human
```

## Two kinds of testbench

The kind is the `testbench` option of the `tb` step (Settings → tb; `auto` by default). The three steps are the same; what each does depends on the kind.

| | `plain` (any IP, no VIP) | `uvm` (an existing protocol VIP) |
|---|---|---|
| `auto` picks it | when no VIP location is set | when a VIP location is set |
| `testplan` | the **test plan**: test cases, each with the REQs it checks; a blocking question for a requirement no test covers (`schemas/test_plan.json`) | the **verification contract**: tests, objectives, scoreboard rules, coverage goals and the open issues you answer, frozen by hash |
| `tb` | `tb_top` and one file per test case in `src/tb/`, compiled with the tool role `sim` against the RTL (fix rounds); `schemas/selected_testplan.json` | architecture, VIP binding, scaffold, the agent's regions; then the RTL as the DUT: conformance, wrapper, compile (`sim_uvm`) |
| `simulate` | every test case runs on its own (`run`, `+TC=<id>`); status from its `TC_RESULT` line | the smoke test and the directed tests (`run_uvm`); status from the UVM report and result line |
| code | `flows/dv/plain/` | `flows/dv/uvm/` ([dut-dv.md](dut-dv.md)) |
| covers | any IP | AXI-style memory-mapped IPs (ID / ADDR / DATA width parameters) so far: another IP is refused with its parameters named |

Both write `schemas/dv_evidence.json` (every run that happened) and `reports/dv_test_results.md`. A worked UVM example with its recorded results is
`examples/axi4_sram_ctrl/` (its own flow `flows/dut_tb.yaml`: the three steps, without the spec flow's).

```yaml
pipeline:
  flow: dv
  step_options:
    tb:      # the options of all three steps (they read them from the tb step)
      testbench: auto       # plain | uvm | auto
      uvm_vip: {vip: {path: $AXI_VIP_HOME, kind: axi4_avip}, integration: {rtl_dir: src/rtl, top: m_vlsi_axi4_sram}}
```

## The `testplan` step (`flows/dv/testplan/`, kind `dv_testplan`): the UVM kind

Builds `schemas/verification_contract.json` (the requirements with their status, the objectives, the scoreboard rules, the coverage goals, the **tests** with the
requirements each checks, the open issues) and `schemas/golden_manifest.json` (the sources the contract was built from), and `reports/dv_review_report.md`
(`schemas/dv_review.json`: who decided each open issue: you, a default you accepted, an automatic default, pending). Unspecified behavior stays an open issue and
a question for you (`questions/testplan.*`); nothing is invented. The gate is human: you review the contract and answer the issues before any testbench is built.
Each open issue has a **scope** (chosen by the stage, kept from run to run; a change request such as `[testplan] OI-004 is a spec gap` reclassifies it): `spec` — the specification is unclear or silent about what the DUT does, so the
answer is a decision about the specification (and the RTL follows it): the question is **→ spec** and the spec step takes the answer; `verification` — a choice of the
testbench alone (how many random vectors, what a check waits for, whether the testbench runs a proof that lives elsewhere, what is not checked in simulation): a design
choice that stays in `testplan` and changes neither the specification nor the RTL. A question the stage asked on its own that only repeats an open issue (the same words,
worded again) is dropped: the issue keeps its permanent ID and you are asked once. A contract frozen before issues had a scope keeps its hash (scope `spec` is the default).
A contract is frozen only when no issue is BLOCKED; the next steps wait for a frozen one. Changes propagate as updates: the contract is made again only when a
source, an answer, a change request or an input option changed. The stage sees the spec, the requirements and the configuration only. The approved standards and
the VIP are options (`uvm_vip.standards`, `uvm_vip.vip`), behavioral inputs of the contract; the integration inputs are not (DUT-DV-026).

## The `tb` step (`flows/dv/tb/`, kind `dv_tb`): the UVM kind

From the frozen contract and the VIP (read only, never generated): `schemas/tb_architecture.json` (`reports/tb_architecture.md`), `schemas/vip_integration.json`
(the probe of the VIP and its binding to the interface contract), the deterministic scaffold in `src/tb/` (`DV_REGION` markers; regeneration keeps the agent's and
your regions and never overwrites hand-edited files), the agent's implementation of the regions (`schemas/dv_worklist.json`, `schemas/dv_validation.json`), compiled
against an interface shell (tool role `sim_uvm`). None of these stages ever sees the RTL (deny_dirs). Then, as the last phase and for the first time, the released
RTL as the DUT (rule DUT-DV-026): read by code for structure and compilation, checked against the frozen interface contract (a difference is a conformance finding in
`schemas/dut_integration.json` and `reports/dut_conformance_report.md`, never adapted to), the wrapper `src/tb/integration/dut_wrapper.sv` and `filelist_dut.f`, and
the compile and elaboration with the RTL. Both compiles are recorded in `schemas/dv_tb_evidence.json`; the shell compile is "not a DUT result". The RTL is an input of
the step: a changed RTL re-runs `tb` and `simulate` and not `testplan`.

## The `simulate` step (`flows/dv/simulate/`, kind `dv_simulate`): the UVM kind

The smoke test (`uvm_vip.integration.smoke_test`) and, with `uvm_vip.semantic.scope: all`, every directed test whose body the agent implemented, run with the tool
role `run_uvm` on the simv `tb` built. A status is `PASS` only when the simulator returned 0, the log shows zero UVM_ERROR and UVM_FATAL, the result line says PASS
and no DV_TODO was announced; a test that ran clean but made no check is `INCOMPLETE`, never a PASS. `schemas/dv_evidence.json` records every run that happened;
`reports/dv_test_results.md` lists the tests, with the ones not run (`todo`). No LLM stage. A failure is a finding about the DUT or the testbench, never a reason to
change the expected behavior.

## The DV spec: the `dvspec` step (`flows/dv/plain/dvspec.py`, kind `dv_spec`)

The plan of the verification, before any test case — modelled on a hand-written DV specification (strategy, environment, components, how a
test is written, how correctness is ensured, then the inventory and the results). Plain testbench only; with the UVM testbench the
verification contract stays the plan (the step writes a note and nothing else).

1. **Review of the spec** (stage `tb_dvspec_questions`, `specqa.SpecReview._qa`): every point that changes a test's expected value, stimulus or
   observation, asked at once and blocking, one more round for what the answers opened (`QA_ROUNDS`). This is where spec gaps surface, once,
   before anything is planned (rv32iv: the test plan, the testbench, the review and the triage each found some, and each answer updated the
   spec mid-flow — 9 spec updates). Questions about how the testbench reaches the design are this step's own decisions (`design_choice`);
   a later testbench step's such question is a `dv_gap` → `dvspec` (`steps/common.testbench_kind_for`; flow `gap_targets: {dv_gap: dvspec}`).
2. **Test plan groups** (stage `tb_dvspec_groups`, `SpecReview._matrix`): the verification matrix — each requirement's functions, the groups
   (controls, live settings, random domains, shared resources, cells no test needs with the spec's reason) and the requirements no simulation
   checks. Code: every requirement planned for in exactly one group (asked again for the rest), each group's **spec features** from its
   requirements' `feature_id` (`plan.add_features`): the trace spec feature → requirement → group → test → result is code.
3. **The document, section by section** (like `spec/spec.md` from its template): `flows/dv/dvspec/template.yaml` (the spec step's template
   format; yours `spec/dv_template.yaml`) has the chapters of a full DV spec — introduction, strategy, environment, components, how to write a
   test (its first subsections — file template, framework macros, running a test — written by code, `dvspec.framework_part`; the LLM writes only what the IP adds: environment API, its plusargs, its rules, its checklist, and only that part goes to the test writers), how correctness is ensured (with the residual risk and its next step), test inventory, results, coverage, reproduction. Stage `tb_dvspec` writes
   **one section per call**, in order, in one session (the first call carries the requirements, groups, parameters, answers, framework facts and
   the existing testbench; the next ones resume it, so each sees the sections before it); the `strategy` section's call also sets each group's
   strategy (`level`, `checker`, `method`, `random_constraints`, `combinations`, `priority`; `plan.GROUP_STRATEGY`). Then `tb_dvspec_review`
   reads the whole document and returns only the sections it fixes (consistency of names / tasks / macros between sections, the template, the
   spec; off with `spec.self_review: false`). Afterwards a change (requirement, parameter, a spec decision — a table row of the spec keyed by
   an id other than a requirement's, `ASM-…`, `DEP-…`: `dvspec.spec_decisions` —, answer, template, change request) is one
   `tb_dvspec_update` call returning only the sections it touches; a section still missing is written alone. The sections `test_inventory`,
   `results` and `coverage` are **code** (`dvspec.CODE_SECTIONS`): results, numbers and coverage are never written by the LLM.

`schemas/dv_spec.json` holds it; **`docs/dv_spec.md`** is rendered by code (`dvspec.render`) in the template's order with `<!-- section: id -->`
markers as in spec.md: the written sections, and in their places the test plan groups, the traceability and every test (test inventory), the
last simulation by status / group / feature (results), mutation and what was not verified (coverage) — re-rendered when testplan, simulate and
signoff end (`dvspec.refresh`; not an output of any step, so a re-render never looks like your edit). Change it with a
change request; its gate is human. TUI: **Sections** — the spec's Sections panel itself (`flows/dv/panels.DvSectionsPanel`, a `tui/views.SectionsPanel`: same layout, keys
and feedback box) on the DV spec: each template section with its status (reviewed / not reviewed / edited / change pending; the code sections
shown, never edited or reviewed); Enter edits its text (`dvspec.set_section`), `v` reviewed at its current text (`dvspec.mark_reviewed`, state in
`state.sections["dvspec"]`; a section the LLM or you change shows as not reviewed again), `w` + ctrl+s a change request scoped to it
(`In section '<title>': …`, applied by the next `tb_dvspec_update`, which returns only the sections it touches), `C` comment, `n` / `d` /
`[ ]` / `E` edit the project's template `spec/dv_template.yaml` (`dvspec.add_section` / `remove_section` / `move_section`), **Groups** and **Traceability** tabs, the document on Files.

**Who uses it.** `testplan` (`planning.dvspec_data`) takes the groups, the inventory and the exclusions as they are and plans only each group's
test cases (no Q&A, no matrix stage; `qa_done`); the group's strategy is in each group prompt. A change of a group's core (`plan.GROUP_CORE`:
requirements, controls, live settings, random domains, shares) re-plans its tests (`plan.group_changes` in the update); a strategy change only
shows in the plan. Its `test_rules` section comes first in the test-quality skill text of the planners, writers and reviewers
(`task.quality_skills`); `environment` and `components` go to the tb_top writer (`task.dvspec_sections`). A flow without a `dv_spec` step:
testplan does the review and the matrix itself, as before.

**Updates, never from scratch.** A new requirement goes to a group, a removed one leaves its group, a changed requirement / parameter / answer /
template asks for a patch of the sections and groups it touches; nothing changed: no LLM. A project whose test plan was made before the DV spec
(`DvSpecStep._adopt`): its groups, inventory, exclusions and its Q&A's questions with your answers and accepted defaults become the DV spec's by
code; the LLM only writes the sections and the groups' strategy (given tb_top's API as it is, `topapi.section`); no test is planned again.



- **`testplan`**: an LLM stage (`tb_plan`, the spec, the requirements and the configuration only) plans the test cases; code numbers them (`TC-001` …), drops unknown REQ ids,
  applies conditional test cases by parameter, checks the REQ coverage and asks again for an uncovered requirement, then raises a blocking question (accept it as not
  simulated, or add a test case). Static / assumption requirements are not simulation coverage. A requirement no simulation of the DUT can check (a frequency goal, a lint or
  coding rule, an SDC / synthesis constraint, a document) is **left out by the planner with its reason** (`excluded` in `test_plan.json`, status `excluded` on the Requirements tab):
  it is not uncovered and nothing is asked about it: you review the list with the plan. The gate is human: you review the plan before any file is written; a change
  request or an answer updates it, and `tb` rewrites only the test cases that changed (a scoped change for one stays `[tb:TC-002] …`).
  Each test case also has a **`test_type`** (`directed`, `combined` — features that share a resource, a state machine or a clock domain —, `constrained_random`,
  `fault_injection`, `stress`; an unknown one is taken as directed, with a warning) and its **`functions`** (the DUT functions it exercises: one check per
  function, so a failure names it), as in the reference flow's test plan. `test_plan.json` counts the tests per type and keeps the plan's warnings (`plan.plan_warnings`:
  a directed-only plan, no constrained_random or fault_injection test in a plan of six or more, requirements whose tests name no failure mode).
  **Q&A first**: before any plan, a sweep (stage `tb_plan_questions`, `QA_SYSTEM`) walks every requirement, interface, register, FSM, error
  case and parameter of the spec and asks, at once, every point that changes a test's expected value, stimulus or observation. Follow-ups that depend
  on an answer are folded into the same question (its options answer the whole branch), and points a test can avoid needing are not asked. These
  questions are blocking (`code: qa` in the questions file): no plan is made and the gate cannot be approved until each one is answered (`q3tui
  answer all` takes the defaults). When all are answered, one more sweep asks only what the answers opened (`QA_ROUNDS` = 2 sweeps in all; a sweep
  with nothing to ask ends it; a changed requirement or parameter starts it again); then the plan is made. The planner sees each answer — and each
  accepted default, marked as one so that no document calls it your answer — with its question. A run that ended at the questions leaves the step's work to do: once they are all closed, also by defaults
  accepted at the gate (`--yes`, auto-answer), the step is out of date (`StepDef.qa_closed`), and the unattended run that accepted them runs it again
  before the next step. The same holds for `dvspec`. After the Q&A, the planner asks only when a test case cannot be written correctly without the answer, and the reviewer only when a
  `must` finding depends on it.
  **Function inventory**: before the test cases the planner lists, per requirement, every function it names or implies (each instruction of an
  instruction set, each register, mode and error case: `inventory` in `test_plan.json`). Code checks that each one is in the `functions` of a test case
  that is not `constrained_random` (a random test adds depth, it does not replace a directed check — rv32iv's first plan reached `lui`, `auipc` and every
  ALU op only through its random program) and asks the planner once more for the missing ones; what is still missing is `function_gaps`, with a warning.
  **Verification matrix, then one batch per group** (a new plan, `--regenerate`, or a plan made before groups existed): stage 1 (`tb_plan`,
  `TbMatrix`) returns the inventory, the **groups** (related requirements with one setup / interface; every requirement in exactly one) and the
  excluded requirements, no test case yet. Each group names its `controls` (enables / modes), `live_settings` (only what the spec lets change while
  the DUT runs), `random_domains` (large stimulus spaces) and `shares` (resources other groups use: a bus, an interrupt line, a buffer). Code makes
  the matrix from it (`plan.matrix`): every function × `normal` / `boundary` / `error`; per group `reset` (mid-operation) and `stress`; `idle` per
  control; `live_change` per live setting; `random` per random domain; `interaction` per pair of groups sharing a resource. A cell no test needs is
  `not_applicable` with its spec reason. Stage 2 plans each group in its own small session (`tb_plan_g<k>`, `tb.parallel` at once; of the other
  groups it gets a line each — title, requirements, features, shares — not their strategy and n/a lists) with only its
  requirements, functions and cells. A **test is one scenario with a case table** (`rows`: id, function, kind, stimulus, expect — each row one
  matrix cell) and an optional **random part** (`random`: the domain, its oracle — a reference model from the spec or a self-check — and the default
  case count); the plan also has a `stress` test mixing groups' scenarios with resets between them. Code checks every cell (and every requirement in
  a group): a missing cell goes back to its group's batch, with the group's tests so far, again while a round still covers something (up to
  `tb.max_fix_attempts` rounds); a long gap list is asked for in pieces of `GAP_CELLS` (60) cells, in parallel (`tb_plan_g<k>_c<j>`; a new test's
  id is code's to give). The matrix stage is told to keep groups to about 5 requirements / 100 cells (one answer holds one group's tests: a weaker
  model's 8-requirement group left 300 cells). The planning stages never read `test_plan.json` / `selected_testplan.json` (denied: the prompt
  carries the plan so far; a regenerate's batches copied the old file's tests), and a batch's test naming a group the plan has none of is that
  batch's group. What is left is `matrix` / `matrix_summary` in `test_plan.json`, with a warning. Expected values and checks use only numbers the spec gives (rule 23). Updates stay one patch call (`groups`
  in `TbPlanPatch` replace by name). The scenario kinds and depth rules (a disabled feature stays quiet, a setting changed while running, settings
  varied together, groups sharing a resource together, a mixed stress test, one end-to-end scenario, no invented numbers) and the per-group
  batches are adapted from the chipstack testplan prompts; the code-checked matrix is ours.
  **Per-case results**: a test marks each row with `` `TC_CASE("c3") `` (code checks every planned row id is in the file) and each random case with
  `` `TC_CASE($sformatf("r%0d", i)) ``; a failed check names its case (`TC_DETAIL TC-012 FAIL: [c3] …`) and `TC_REPORT` prints
  `TC_CASES <tc> run=<n> failed=<k>`, `TC_CASE_FAIL <tc> <case>` and `TC_CASE_RAN <tc> <case>` (`dv_check_activity.json` `cases`, the report's
  "Cases passed"). The id in the file is not enough: a passing test whose planned case never ran (its `TC_CASE` only in a branch no run takes —
  rv32iv TC-001's c5) or whose planned failure mode's check never ran goes back to `tb` from `simulate`, scoped to the test, by code (bounded by
  `pipeline.escalate_after_repeats`, then a warning). A passing test that logs `UNCHECKED` had no expected value: it goes to `testplan`, scoped to its group, with the
  same bound; the planner takes the value from the spec, the parameters or an answer, else asks you — never the number measured on the DUT. A random
  part takes its seed from `tc_seed(<default>)` (`+SEED=<n>`) and its count from `tc_rand_n(<default>)` (`+TC_RAND=<n>` for a stress run). The
  testbench writers work one plan group per writer (split past `tb.tests_per_agent`). The tb option `groups` (`pipeline.step_options.tb.groups: [<group>, …]`)
  writes only those groups' tests (a pilot before the whole plan; the others stay unselected, their files kept); an unknown group fails the step.
  **What a writer is given** (`flows/dv/plain/context.py`, by code — rv32iv's writers fetched it themselves: one ran 48 tool calls, 9 spec reads
  and 4 of tb_top, 5.48M input tokens): the run's shared part — the tb_top digest, the bodies of the tb_top tasks the tests written so far
  call most, one test written and reviewed as an example, the parameters, the `tc-quality` skill and the DV spec's rules: the same text for
  every writer, sent as the stage's shared context (`Stage.shared`, the end of the system prompt: the next writer reads it from the prompt
  cache; writers started together start 12 s after the first for that) —, then in its message its own part (the spec sections its tests' requirements come from — `source_section` of the structured spec, and the sections
  the tests' text names; a reference with an id, `§3 REQ-FUNC-011`, is that id's line with its table's header, not the whole section — the
  lines that define the ids its tests use, and the bodies of the other tasks they name). Its stage (`Stage.context_lines`) refuses a `Read` of
  lines it holds (the prompt, an earlier Read), saying where they are; soft limits (no turn limit: a stage cut short loses its work): after 8
  lookups (Read / Grep / Glob) a lookup is refused ("write the files now"), after 3 Edits of a file an Edit is ("one Write of the whole file").
  A file failing the framework checks is fixed in the writer's own session (resumed: only the problems; the files are in its context).
  **Plan review**: fresh, read-only reviewers (stage `tb_plan_review`, the skill `tc-quality`, the spec, never the planner's session) check the
  inventory against the requirements, failure modes no legal input can show (a swap of a commutative op's operands), expected values the spec does not
  give (a `spec_gap` question instead), missing preconditions / bounds / FSM encodings, internal signals the spec does not name, and depth (a large
  stimulus space without a constrained-random test; a published standard whose conformance suite is not used). Its `must` findings go back to the
  planner, then the plan is reviewed again, up to `tb.review_rounds`; what is left is `review` in `test_plan.json`, with a warning. A large plan is
  split for the review (`plan.review_chunks`): whole groups together, about `REVIEW_ROWS` (400) case rows per reviewer (`tb_plan_review_c<j>`), in
  parallel (`tb.parallel`); each reads its tests in full, its groups and their inventory, and the other tests by name (one reviewer of rv32iv's
  248-test plan read 1.7M tokens). A later round reads only what the fix changed and what the findings named, and the fix call sees those tests in
  full and the others one line each. The planning prompts name the spec files to Grep (a Grep of `spec/` is blocked: it holds `spec/ref/`), the case
  kinds (random stimulus is a test's `random` part, not a row; `kind` is an enum in the schema) and say that only the task's REQ ids count (labels in
  the spec text, e.g. `REQ-RESET-003`, are not ids).
- **Test quality** (the playbook skill `tc-quality`, `flows/dv/skills/tc-quality/SKILL.md`; yours in `config/skills/` wins): a test case is worth
  something only if a plausible DUT bug makes it fail. The planner, the writers and the reviewer all get the skill (rules Q1–Q11: observe the DUT,
  never the testbench's own drives or constants; prove the precondition of a "cleared / did not happen" check, and that a case named after a
  state or a cycle reached it (a `TC_CHECK`, not a note); observe where the bug would differ — a timeout is not a latency check: count the
  cycles against the spec's number; compare exactly (counts, whole logs, one expected value); do not check what the spec leaves open (ask);
  read a DUT value before calling a helper that resets it (Q11);
  distinguishing stimulus — carries across lanes, sign bits, values unlike the defaults; every side effect and every "must not happen"; illegal
  inputs partitioned by field; every monitor counter in the shared end-of-test check; expected values from the spec; every wait times out into a
  failure). The plan lists each test case's **`failure_modes`** (the DUT bugs it catches, each "bug → the check that sees it") and **`observe`**
  (where it sees the result); a test case without a failure mode is a warning of `testplan`. A requirement only an elaboration or a separate
  build can show (illegal parameters rejected by `$error`) is `excluded`, never a simulation test case that prints PASS. These rules came from the
  review of a generated rv32iv testbench (reset checks with no precondition, carry-free vector adds, monitor counters never checked, parameter
  "tests" that never elaborated).
- **`tb`**: the environment is UVM-like in plain SystemVerilog: `tb_top.sv` (DUT, clock / reset, includes) and one file per common component, `src/tb/env/<name>.svh` (driver, monitor, checker / scoreboard, reference model …), each `include`d inside module tb_top (one compile scope; `gen.top_problems` fails a component file tb_top does not include; the environment writer may write tb_top.sv and src/tb/env/; the test writers get one digest per file, `topapi.section_files`, and change detection compares all of them, `gen.env_text`). The DV spec's component section names these files.
  Code writes the result macros, the test includes and the runner; the LLM writes the environment and, in groups, the test case files (only its own files; each group writer and reviewer gets tb_top's digest by code —
  `plain/topapi.py`: declarations, macros, task prototypes with their comments and line numbers, no bodies, and each task's **side effects by
  code** (`topapi.side_effects`: the module-scope signals it drives, also through the tasks it calls, "⚠ touches reset", whether it waits for
  clock edges — rv32iv: `dmem_rd` reset the core through `host_enter`, and six tests checked the halt state after it, i.e. reset values; the
  tb_top writer also states side effects in each helper's header) — and reads a body only when it needs it); code checks them
  (`task automatic <name>()`, a `` `TC_CHECK ``, the `// TC-001 | REQ-…` first line; by `plan.quality_problems`: no `` `TC_CHECK `` on a constant 1,
  and an `// FM<k>:` tag above the check that catches each planned failure mode; for a test just written the tag also says what the buggy DUT
  shows — `// FM<k>: <bug> → <seen> instead of <right>`, `quality_problems(strict=True)` — so the writer has shown its stimulus separates
  them (rv32iv: ~35 of 152 first-review musts were a stimulus with which the buggy and the right DUT gave the same value; files written before
  the rule are not sent back for it)). **A test whose file exists is updated, never written
  again** (only a new test, a missing or empty file, or `--regenerate` gets a writer): what each test was written from (its plan row, its
  requirements' text, the parameters, the answers) is kept in `.q3tui/tb_inputs.json`, and code says what changed — case rows added / removed /
  changed, a field's was / now, a requirement's was / now text, a parameter, an answer, the tb_top declarations it uses, your change request, a
  failed framework check — to a small session (`tb_upd_g<k>`) that gets those lines, the plan row as it is now and the file, and edits only the
  affected part (rv32iv: a decision that changed two requirements sent 16 tests back to full writers, ~$1.30 a group). An update that leaves
  the file as it was is not reviewed again. Then a **read-only reviewer** (the skill, the spec, the requirements, tb_top and the test cases,
  not the RTL) reads the test cases just written or updated: a fresh session (`tb_review_g<k>`), or **in team mode** (`team.enabled`) a turn of
  the writer's own session (`tb_qa_g<k>`: the writer's system prompt, shared context and tool list, nothing writable, its context read from the
  prompt cache instead of a fresh reviewer reading tb_top, the spec and the tests again; its fixes go on in that session too. Every stage of
  such a session answers with a JSON block in its reply (`Stage.text_json`), not through the SDK's structured output — that is a tool with the
  result's schema, and a review resuming a writer would have another tool list; and their names are unit-level (`roles.UNIT_LEVEL`): rv32iv's
  reviews ran as tasks of the verifier, under its charter, and each wrote its writer's 80–100k tokens to the cache again). The reviewer does not grade: each finding (`TcFinding`) says whether a plausible DUT bug passes the test as written
  (`bug_passes`, and that `bug`); code makes those `must`, the rest `should` (rv32iv: the reviewer called "cannot catch FM9" a `should`, so it was
  never fixed). Each finding also says who fixes it (`owner`): `test` (the file) goes to a fix session (`tb_fix_g<k>_q<r>`, musts first, the
  first round the should ones too); `plan` (the plan row itself is wrong or short: an input class missing, an expected value or size the spec
  contradicts, a case that cannot catch its failure mode) is not a tb fix that cannot solve it — a streamed plan gets the test sent back with
  the finding as its comment (`test_rework.json`: the planner reworks that test only, never a change request that replans everything; while a
  test sent back is not given to the planner yet the plan step is out of date — `more_to_do` — also when the review ran inside the plan
  step's own streamed run, which ends with the file already among its inputs), once per test (`review_returns` in `test_review.json`): what the
  review finds in the plan row of a test already reworked for it is recorded in the report and the test stays (else signoff never comes), and
  otherwise it is warned about; `spec_open` (the test checks what the spec leaves open) becomes a question (`spec_gap`) and the fix drops that
  check. After a fix the review **only verifies** (`review_verify_prompt`): the findings it was sent and the diff of the fix — not a new search
  of the whole test (rv32iv: of 96 musts of the second full reviews, 56 were new ones no round was left to fix). `tb.review_rounds` times
  (Settings → TB "Quality review rounds", default 1, 0 = no review; later rounds fix musts only). What is left is recorded as `quality_findings` on the test case in `selected_testplan.json` and
  warned about: the test still runs, the finding says what it does not prove. Only written or changed test cases are reviewed. The step then compiles with the tool role `sim` against `src/rtl` (a missing RTL skips the compile, and
  `simulate` then waits). An error inside the RTL is not fixed by the testbench: it is a question. `run.sh` and `filelist.f` are generated.
- **`simulate`**: each selected test case runs with `+TC=<id>`; `TC_RESULT <id> PASS|FAIL` (and `TC_DETAIL <id> FAIL: <msg>` for each failed check) is read from the log. No result line is a
  FAIL, never a guess. **The result macros** (`plain/gen.COMMON`, written by code): a `` `TC_CHECK `` whose condition is X / Z fails; every check counts itself under
  `` `__FILE__ ``:`` `__LINE__ `` and `` `TC_REPORT `` prints `TC_CHECKS <id> n=<k>` and one `TC_HIT <id> <file>:<line> <n>` per check that ran; `` `TC_SEED(seed) `` logs a
  random test's seed; `` `TC_SUMMARY `` makes the simulator **exit non-zero** when a test case failed (`$fatal`, rule VER-08: a test passes only when its checks and the
  exit status both pass — `plain/simulate.judge` reads the failed checks before the exit code, so the note still names them). **Check activity** (`plain/activity.py`,
  the reference flow's `property_activity` for checks): a test case that reported PASS without evaluating a single check is FAIL; a check of its file that never ran
  (a branch or loop the stimulus never reached) is recorded — a check's hits are those on the lines of its own call (`activity.statement_end`), a
  check inside a `` `define `` counts where the macro is used (not at the definition), and a helper copy another test file compiled behind the same
  `` `ifndef `` guard is reached when that file's identical check ran —, and a planned failure mode whose `// FM<k>` check never ran is warned about — the test passed without
  checking it (`schemas/dv_check_activity.json`, per test: checks run, the ones never reached, the failure modes never checked, the seeds).
  A single-test run requires one matching `TC_RESULT` and one positive `TC_CHECKS` counter. Duplicate reports, contradictory failure details and inconsistent
  row counts fail the run. Rebuild legacy testbenches and rerun simulation to provide these records. A failed test whose log names an input file
  that exists nowhere in the project (a program list, a hex image, a golden-model export; `plain/simulate.missing_inputs`, by code) is **BLOCKED**: it is not triaged, nothing is
  handed back (the testbench cannot make those files), the step warns with the files and `reports/dv_test_results.md` lists it. Blocked tests alone do not fail the step; their
  other checks are judged once the inputs exist. Only the testbench's own failure lines (`TC_DETAIL`) name a missing file when the log has them: a file the
  testbench probes and goes on without (an optional `.xskip`, the simulator's "Cannot open file" warning) is not one. A test killed at the time limit of the
  `run` tool (`timeout_s` in config/tools.json) is **TIMEOUT**: not judged, not triaged, a warning to raise the limit; the other tests still run (a `run` tool
  that fails without a readable error still stops the step). The tests run in parallel, `tb.sim_parallel` at once (Settings → TB "Simulations at
  once"; empty = 80 % of the CPU cores); the results, the evidence and the report keep the plan's order.
  **A test that passed is not run again while nothing its run depends on changed** (`tb.rerun_passed: false`, the default; Settings → TB "Re-run
  passed tests"): `plain/simulate.fingerprints` digests, per test, the RTL, the testbench but the tests (src/tb without `tests/` and the generated
  test lists `tb_tests.svh` / `tb_run.svh` / `run.sh`), the programs' sources (src/sw) and the manifest's `prog_dir`, the `compile` and `run` roles, then
  the test's own file, its manifest entry's `files` / `external` / `plusargs` / `plusargs_file` and the files they name (never prepare's summary,
  notes or statuses: they change with every update of prepare, and every test ran again). A test whose last result is PASS with the
  digest it has now (`passed.fp` in `dv_test_results.json`) keeps its result (`kept`, note "kept: …"), its evidence (its earlier entry again, `kept`),
  its checks (`dv_check_activity.json`; not handed to tb again) and its coverage; when every test is kept the simv is not compiled either. A test that
  failed, was blocked or did not run always runs; `--regenerate` and `tb.rerun_passed: true` run every test (rv32iv: each batch of a streamed plan,
  and the fix loop after the last one, re-ran all ~230 tests — ~45 minutes — for the few new ones).
  `schemas/dv_test_results.json` has every selected test while they run (PENDING, RUNNING, then its result; `last`: its result in the run before; `est_s`: its
  time then, the evidence's when there is no run before; `jobs`, `order`: the slots and the start order, for the time left), rewritten as each
  test starts and ends: the **Tests** tab is live. The evidence of the run before stays until the tests are over (the TUI shows it meanwhile). A run that is
  stopped marks its unfinished tests NOT_RUN (a killed one: the TUI does, once its process is gone).
  **After a fix, the tests that did not pass in the run before run first** (FAIL and BLOCKED in its `dv_test_results.json`; a test that run did not finish counts with its result before: `plain/simulate.bad_before`); the others take the
  slots that are left. When one of them that was FAIL fails again (its fix did not work), and the tests left would take longer than
  `simulate.STOP_WORTH_S` (300 s, by their time in the run before, over the simulation slots; otherwise they finish and their failures go to the
  same triage — rv32iv: 136 of 149 one-second tests were left NOT_RUN to save about 2 minutes), the tests that did not fail before stop (the running simulators are
  killed through `run_role(…, stop=)`, the others are not started: NOT_RUN, no evidence, in the report) while the ones that failed before finish, so the
  same triage gets all of them; the fix loop goes on. A cancelled run (Ctrl-C, `x` in the TUI) kills its simulators the same way instead of waiting for them.
  A test not run (NOT_RUN) is no new result, not a failure: the Tests tab shows it grey with the result it had before (`NOT_RUN (PASS before)`)
  and does not count it as urgent; `simulate` is out of date while the last run left tests not run (`SimulateStep.more_to_do`: "N test(s) not
  run in the last run"), so the next run runs them even when the fix loop ended elsewhere (rv32iv: 136 tests that had passed showed a red
  NOT_RUN under a simulate that looked done).

## Hand-offs (`flows/dv/handoff.py`)

**Reset and team sessions.** In team mode a reset also clears every role session that worked for a step being reset
(`roles.Team.stale_roles`: each role records the steps that gave it tasks, `RoleState.steps`; a session from before that record: the steps from
the run logs), its notes backed up with the files — otherwise the next run works from memory of what was thrown away (rv32iv: the DV spec
rewritten after a reset described the old testbench's tasks from the verifier's session). A role that worked for none of them keeps its session.

**Reset.** Resetting the test plan (or `dvspec`, which resets it) withdraws every request this flow sent — to the rtl flow and to its own
steps — since the tests they were about are gone (`handoff.withdraw`, `PlanStep.on_reset`); they are kept in `schemas/handoffs_withdrawn.json`,
and the new tests find what is still wrong. Your own change requests stay.

What the dv flow sends and still waits for: the triage's RTL bugs (a change request for the `rtl` step of the flow that owns the RTL,
`tb.handoff_flow`), its testbench and program bugs (`tb`, `prepare`), the unrun-case check and the test review. A request for another
flow's step does nothing until you run that flow, and the dv flow did not show it (rv32iv: 10 RTL change requests waited in the rtl flow while
simulate looked like it was only failing). Now:
- **simulate → Hand-offs** tab: every pending request the flow sent — to whom, which flow has to run, the unit, the tests, the request;
  the ones for another flow first (they wait for you), the ones for this flow's steps after (its run takes them);
- the simulate step's **note** (`StepDef.notice`, whatever its status): `↗N` in the step list, "N fix(es) waiting in the rtl flow: m_soc_bus,
  … — run it, then this flow again" in its banner and in `q3tui status`;
- **the same bug handed again to another flow is one request** (`handoff.merge`: the same scope, from the dv flow, about tests all in the new
  one): the new request carries what the earlier ones said ("said before, same tests, not run yet: …" — an earlier diagnosis may be the right
  one); your own requests and ones about other tests stay (rv32iv: 10 requests for about 4 bugs). Requests for this flow's own steps are taken
  by its next run and are not merged.

## Streaming (`tb.stream`, `flows/dv/plain/review.py`)

A plan of hundreds of tests takes hours; with `tb.stream: true` you see, approve and run tests while the rest is still planned:

- **Waves.** After the matrix, the first wave asks each group for at most `tb.first_wave` (3) tests, its main normal behaviour first; each
  later wave asks for at most `tb.wave_tests` (6) more of what is still missing, with what the checks found (strict mode: code's checks and
  the verifiers' votes, per test) and what you sent back. Waves stop when nothing is missing or a wave covered nothing. Each group's answer
  is taken and saved as soon as it comes (`schemas/test_plan.json`, the step's state with `partial: true`): a test keeps the id it got first.
- **Your review, per test** (`schemas/test_review.json`; testplan → Tests: `a` approve, `A` approve the group's tests not reviewed yet,
  `b` send back with a comment, `d` drop; the ops `approve_tests`, `send_back_test`, `drop_test`, also as assistant tools and CLI commands: `q3tui approve-tests`, `send-back-test ID -m …`, `drop-test ID`). A decision holds
  for the test as it was (its content hash): a test the planner changed since is `changed`, to review again. A test sent back goes to its
  group with your comment and comes back reworked; one the planner left unchanged waits for you again (asked once per comment). A dropped
  test leaves the plan and the planner is told not to plan it again the same way.
- **The lane.** While the plan step runs, the flow's `tb`, `prepare` and `simulate` steps (found by kind) run whenever the set of approved
  tests changed: `tb` writes only the approved tests (in stream mode its selection is `review.approved`, and the review file is one of its
  inputs), `simulate` runs them and its triage's testbench fixes loop (bounded by `pipeline.max_fix_iterations`). A failing lane step is a
  warning; RTL fixes and questions wait for the run's own steps after the plan. A step the lane ran while the plan changed stays out of date
  for what changed (the engine treats another step of the same run like another run).
- **The end.** The step ends when every test is generated: after the waves it takes the review you gave so far (tests sent back are
  reworked, dropped ones leave), the lane builds what you approved, and the step ends — it never waits for the rest of your review (rv32iv:
  a run sat idle for hours with 141 tests unreviewed). What you decide later is taken by the next run: an approval makes `tb` out of date
  (the review file is its input), a test sent back or dropped makes the plan out of date (`schemas/test_rework.json`, those decisions only,
  is one of its inputs), and that run reworks only those tests — no new waves, no other group asked (the comments already given to the
  planner are kept in the step's state, `tried`). The plan's gate is approved by your review (`StepDef.reviewed_by_user`): every test
  approved or dropped. Unattended (auto-approve, auto-answer, `--yes`, or the plan's gate mode `auto` / `none`) each test is approved as it
  comes.
- **Batches** (`tb.batch_groups`, 1 — each group simulated as soon as it is written and reviewed; 0 = all): `tb` writes the approved tests of the first groups not written yet, then they are compiled and
  simulated, then the lane goes on with the next groups at once (`step_meta.tb.queued`: the approved tests waiting); the waiting ones are
  `queued` in `selected_testplan.json`, not selected (simulate runs only what was built). Once the plan is done the lane builds every batch
  before the step ends. A run batches too: a `tb` with approved tests queued is out of date (`StepDef.more_to_do`, "N approved test(s) for the
  next batch") and asks the run to loop (`meta["loop"]`), so the run goes tb → prepare → simulate → tb … until every approved test is built —
  each batch simulated as it is written, never the whole plan before one simulation (rv32iv: 151 approved, nothing simulated for hours). While
  batches remain, failing tests are recorded and the next batch built: the triage judges the failures once, after the last batch (the same RTL
  bug judged after every batch would cost a triage each time and turn into a "keeps failing" question that stops the run). Except a failure most of
  the tests run share (the same message, numbers and case labels aside, in at least 5 tests and half of those run: `plain/simulate.shared_failure`):
  a fault of what they all use (a monitor, a model), judged now — once per message — so the batches still to build do not fail on it too. `signoff` waits
  for the whole plan (below).
- **A part is not a green done** (`StepDef.partial`, `StepView.partial`): while tests wait for your review or are not built, `testplan`
  ("9/151 tests approved"), `tb` ("9/151 tests built"), `prepare` and `simulate` show yellow with that note (TUI step list and banner,
  `q3tui status`: `done (part)`). The plan's gate is not approved over tests that wait for you (`pending_reviews`: approve them, ctrl+a, or
  approve with force); it approves itself when the last one is (`reviewed_by_user`). rv32iv: the plan's gate was approved with 142 tests
  unreviewed, and every step showed green on 9 tests.
- **Sign-off is of the whole plan.** `signoff` cannot run (`missing_input`) while a planned test is not built: not approved by you yet
  (`compile_status: "not approved"` in `selected_testplan.json`) or approved and still queued — mutation and the report would otherwise
  measure a few groups and call the requirements of the rest uncovered. rv32iv, before: all 180 approved tests were written (hours) before one compiled.
- **A run killed part-way** (any mode) plans on from the plan it saved, not from scratch.
- **Each group's tests as it answers** (`testplan`, not streaming too): the groups' answers are taken in the groups' order (the ids follow
  the plan's), each as soon as the ones before it are in, and the plan is saved then — testplan → Tests fills in while later groups plan.
- **Each test as it is written** (any mode, `tb`): `schemas/selected_testplan.json` is written again whenever a writer starts or ends — each
  test's `compile_status` is `queued` / `writing` / `reviewing` / `written` until the compile check (`metadata.writing: true` meanwhile) — and
  the hashes of the tests written so far are saved with it, so tb → Test cases fills in as the tests are written and a run stopped part-way
  does not write them again.

## Strict planning (`tb.rigor: strict`, `flows/dv/plain/rigor.py`)

For a weaker (cheaper, free) model: the plan's quality is carried by checks, not by the model, so a weaker model takes more rounds and longer,
not a weaker plan (rv32iv: one free model's normal plan left 8 requirements and 276 cells uncovered, and wrong expected values a reviewer found but
the fix did not remove). Everything is general (any IP, any spec); the normal path is unchanged.

- **Quotes, checked by code.** Every case row has a `spec_quote` (the spec sentence its `expect` rests on, copied exactly; a part may be skipped
  with …; a user's answer or a settled decision counts), and so does every n/a cell. Code looks for it in the spec documents, the requirements and
  the answers (case, markdown marks, spacing and dashes ignored): a quote that is not there sends the row back; an n/a without one is taken out (the
  cell is missing again) and the group is told why.
- **Numbers, computed by code.** Every number of an `expect` is in its quote (a valid one), its stimulus, its requirements or the parameters, or
  is a `{formula}` over the parameters and numbers (`+ - * // % ** << >> & | ^ ~`, comparisons, `a if c else b`, `mask`, `sext`, `lane`,
  `pack`, `clog2`, `min`, `max`, `abs`; parsed with `ast`, nothing else runs; no number over 4096 bits, checked before each operation: a
  model's `pack(0xFFFFFFFF, …)` (the width last) was a 4-billion-bit number and the run was killed for memory). Code writes `<value> (= formula)` and checks it again later (a
  wrong value is corrected). 0 and 1 are free.
- **Small calls.** A new plan's group batches are pieces of `tb.rigor_piece` matrix cells (a few functions each), in parallel; a fix is a piece
  of problems, a test's problems always in one piece (two pieces never edit one test); a test resent without its id is matched by name.
- **Verifier votes.** Each test that passes the code checks and was not verified in its current form is checked by fresh read-only calls
  (`tb_plan_verify_<n>`, `_v2`, `_v3`): per row `supported` (the quote and the spec give exactly this value), `can_fail`, `complete`, and the
  failure modes. Two votes first; a third only when they disagree; a row is a problem when most votes flag it.
- **Rounds on progress.** Code's problems, what is missing and the verifiers' problems go back to the groups together, then everything is checked
  again — while a round lowers the count, up to `tb.rigor_rounds`. What is left is `review` in `test_plan.json` (rule `strict`, severity
  `must`), with a warning. The plan-wide reviewer and the normal gap rounds do not run in strict mode. Switching `tb.rigor` re-plans (the plan's
  hash): from the current plan, checked and fixed.

## Sign-off: the `signoff` step (`flows/dv/signoff/`, kind `dv_signoff`)

How strong the testbench is and what was verified (rules VER-11 and VER-12 of the reference flow); plain testbench (UVM: `dv_mutation.json` says N/A).

- **Mutation** (`plain/mutation.py`). An LLM stage (`dv_mutants`, fresh; the spec, the requirements and the RTL — never the testbench, `deny_dirs`: a bug chosen to fit
  or dodge the tests would measure nothing; the playbook skill `bug-injection`) proposes `tb.mutants` requirement-matched bugs as data: a file, an exact `find` text, its
  `replace`, the requirements it breaks, what a test would see. Code checks each (an RTL file, `find` occurs once, not a duplicate; a rejected one is asked for again
  while too few are valid), copies the RTL to `build/sim/mutate/<id>/rtl` with the bug (**never `src/rtl`**, nor `src/tb/filelist.f`), compiles the testbench with
  it (role `sim`) and runs the tests that passed (role `run`, `tb.sim_parallel` simulators at once: one per mutant, and a mutant runs its next tests on the slots no mutant uses —
  a survivor runs every test, one at a time before: 70 min for two survivors on rv32iv beside 17 idle slots): the tests of its requirements first, then the others, until one
  fails. **Caught**: a test failed or timed out (the test and its failed check are recorded). **Not compiled**: never counted as caught. **Survived**: every test
  passed; a fresh reviewer (`dv_mutant_review`, advisory; it sees the RTL, the mutant and the testbench) says **equivalent** (no behaviour the spec defines differs:
  left out of the score), **missed** (a change request `[tb:<tc>] From mutation testing (M-002, REQ-…): …` in spec terms — the testbench's writers never see the RTL —
  for the test case it names, or to `testplan` for a new one; the fix loop runs tb, simulate and signoff again; a mutant is handed over once, and one still not caught
  after its change is reported) or **unsure** (counts as not caught). `tb.mutation_hand_back: false` only reports. The **score** is caught / (compiled − equivalent),
  overall and per requirement, against `tb.mutation_threshold` (0.85): a requirement below it is `partial`. `schemas/dv_mutation.json`, `reports/dv_mutation.md`.
  Mutation waits (`not_run`) for a complete passing regression, including blocked tests, and resolution of plan, source and evidence defects. `tb.mutants: 0` switches it off.
  Reuse requires the same RTL and testbench (`gen.sources_hash`), edit and simulation inputs (including the plan, spec, tools and program files).
- **The verification report** (`plain/report.py`, by code: `schemas/dv_verification_report.json`, `reports/dv_verification_report.md`): the sources it was derived from;
  the tests by status and by type; every test with its purpose, type, functions, requirements, status, checks run, failure modes never checked, seeds and cause; the
  **failure analysis**, one row per distinct signature with its category (`dut`, `testbench`, `specification`, `environment`, `tool`, `unclassified`; from the
  triage's verdict: rtl_bug → dut, tb_bug / prepare_bug → testbench, spec_issue → specification; TIMEOUT / BLOCKED → environment, ERROR → tool), evidence, cause,
  action and the AI triage as an advisory review; the **coverage per requirement** (tests passed, functional coverage, mutation score, status: `verified` — every test
  passed, every planned failure mode's check ran, its covergroups at the functional coverage goal, mutation at the threshold —, `partial`, `failing`, `not_run`,
  `uncovered`, `excluded`); and **what was not verified**: the requirements left out of simulation with their reason, the uncovered ones, the failure modes and
  checks that never ran, the reviewer's open quality findings, the bugs no test caught, the requirements below the threshold or with no mutant, the covergroups
  below the functional coverage goal, formal proof and code coverage (not in this flow).
- The gate is **human** by default (`gate_signoff_approved`). The report lists `signoff_blockers`; manual approval, `--force` and unattended runs all respect them.
  The plain flow checks DV functions against their own requirement IDs, matrix gaps, supplied quotations, active row markers and failure-mode checks.
  A supplied quote must match the specification, a parsed requirement or a recorded answer; one too short to check (under 12 characters) is a warning.
  Strict mode blocks on short quotes and requires missing ones to be supplied. Mandatory plan and testbench findings stay open until fixed or accepted. The current plan, selection, compile status, logs, activity and coverage must agree,
  and enabled coverage and mutation goals must be met. A log that says `UNCHECKED` blocks although the test passed. Stale inputs or changed logs require rerunning simulation; unchanged passing cases retain their logs.
  A diagnostic report remains available when approval is blocked. The status views keep the check's last answer while no file or setting it reads changed
  (`StepDef.shown_blocker`, `conformance.stamp`); approving and the end of a run always check the files themselves.
- **Accepting a finding** (`plain/accept.py`, `schemas/dv_signoff_accepted.json`): a judgement — a `must` finding, a quote not in the spec, a planned function or
  matrix cell without a test, a failure mode never checked, a requirement below the mutation threshold, a coverage group's holes — has an id in the report and can be
  accepted with a reason: `q3tui accept-finding <id> -m "…"` (`--withdraw` takes it back), or sign-off → Blockers in the TUI (`a` / `w`); then run `signoff` again.
  It stays in the report under "Accepted by you", and blocks again when the finding's text, the test's plan row or its file changes. Missing, stale or
  contradictory evidence has no id. Only you accept: no gate mode, `--force`, unattended run or assistant tool does.
- **Failure-mode tags** (`activity.fm_links`): a `// FM<k>:` tag (also `// FM1/FM4: …`, `// FM1: …; FM4: …`) belongs to the first check at or after it in its task: a
  `TC_CHECK`, a macro that checks, or a call of a helper that checks (the test file's or the environment's: reached when any of its checks ran). A tag with no check behind it is an error in a
  file being written; in an existing file it is a warning of the report, and the file is not sent back to a writer. A first line with another requirement list than the plan's is rewritten by code.

## Functional coverage (`flows/dv/plain/coverage.py`, plain testbench; `tb.coverage`)

Do the tests exercise enough of each group's stimulus space and behaviour? A covergroup per test plan group, native SystemVerilog (any simulator's database,
GUI and reports see it), measured from the simulation logs by code — no vendor report parser — and closed in a bounded loop.

- **The model** (`schemas/dv_coverage_model.json`, the DV spec's: its stage `tb_dvspec_coverage`, after the sections). Data, per group: `sample_at` (one event the
  testbench sees at the DUT's ports), the coverpoints (what is sampled, in spec terms, width / signed) with their bins (`bins`, `array` — one per value —, `ignore`,
  `illegal`, `default`; values as an SV value set), the crosses (2 or 3 points, `ignore` tuples with `*`), `req_ids`, `notes`. Code checks it (`coverage.problems`:
  identifiers, duplicates, unknown crossed points, empty bins, a bin outside what its width holds, a point with no bin that counts) and asks once for the fixes;
  a name that is an SV keyword (`byte`) gets a trailing `_` when the model is read. The generated file never goes to an LLM fixer: a compile error in it is a
  change request `[dvspec:coverage] …`.
  Updates, not re-runs: each group's `basis` (its core, its strategy, its requirements' text) is kept; only a group whose basis changed is asked again, a group gone is
  dropped, a group asked for and not returned is warned about once. A change request `[dvspec:coverage] …` asks for every group again. A DV spec made before the
  model (or `tb.coverage` switched on later) is out of date for it alone (`more_to_do`).
- **The SystemVerilog** (`src/tb/tb_coverage.svh`, code; `tb_common.svh` includes it; an empty model leaves only the report function): per group a class `cov_<group>`
  with the covergroup (`with function sample(...)`, `option.per_instance`), a `sample(...)` that calls `cg.sample` and logs the bin each value fell in with `inside`
  on the same value sets (ignore / illegal values leave every bin of their point; a cross logs the product of its points' bins), and its handle `cov_<group>_h`.
  `TC_REPORT` prints per test `TC_COV <tc> <group>[.<item>] <pct>` (the simulator's `get_inst_coverage()`) and `TC_COVBIN <tc> <group>.<item> <bin> <hits>`.
  The environment writer is given each group's call and event (`coverage.api`) and samples it from a monitor; code requires every group sampled somewhere in
  tb_top / env / tests and `tb_common.svh` included before the components (`coverage.sample_problems`: problems starting `coverage: ` are a small fix of tb_top,
  never a rewrite).
- **Measured** (`simulate`): each passing test's lines (`coverage.parse`); a test that did not pass counts for nothing. `schemas/dv_coverage.json` keeps each test's bins
  — this run's, and an earlier run's for a selected test not run now — and code merges them (`coverage.merge`, IEEE 1800 §19: only explicit bins count, `default`
  never; a cross's bins are its points' counted bins' product minus its ignore tuples; a group is the mean of its points and crosses; the score the mean of the
  groups), minus the bins you left out. Each test's percentage computed from its bins is checked against the simulator's: a difference (> 0.1 point) is a warning
  (the two disagree on a bin). `reports/dv_coverage.md`: the score, per group its points and crosses with hits and holes. Verified on VCS X-2025.06
  (`tests/test_dv_coverage.py`, skipped without a simulator).
- **Closed, bounded** (`simulate`, when every test passes, every batch of tb is built and nothing went to tb / prepare; a group with a BLOCKED test waits
  for it — its holes may be that test's —, the other groups go on): below `tb.coverage_goal` (100), each group below it goes
  to `testplan` scoped to it — `[testplan:<group>] Functional coverage of group …: holes — <point> (hit/bins): <bin> = {values}, …` — and `testplan` re-plans only
  that group (its batch, the request as what is missing); a group never sampled also goes to `[tb:top]` (its sample call is never reached). Bins
  the literals in the testbench's `sample(...)` calls rule out (`coverage.constant_samples`, read by code: a point every call gives a literal; a cross no
  single call gives all its parts) are the monitor's fault, not a missing test: they go to `[tb:top]` only, once per point / cross
  (`meta["coverage_constant"]`); still there after that they are holes like the others (rv32iv: the image position sampled as `2'd1`). Rounds: at most
  `tb.coverage_rounds` (3): the rounds go on until `tb.coverage_goal` is reached or they are used (a round that raised nothing does not stop
  them — `tb.coverage_stop_flat: true` does; rv32iv's closure ended after a flat round with holes a next round could take); then a warning names
  the holes and stops (`meta["coverage_rounds"]`). Settings → TB: "Coverage goal", "Coverage rounds", "Stop when coverage stalls".
  The request gives the definition (`what`) of each point behind the holes (a cross's: its points', `coverage.definitions_text`): the testbench samples
  exactly that, and a bin the definitions rule out is `coverage_unreachable`, not a test to plan. Each request is recorded per group
  (`meta["coverage_handed"]`: its holes and the group's tests then); the next one names the tests planned since that pass while the same bins are
  still holes — what they do is not what is sampled (rv32iv: a test for "x0 as both sources at distance 1–3" passed and hit nothing, the point's
  definition gave a source without a producer no distance). The DV spec's model is asked for the same: each `what` says the value in every case
  the event leaves undefined, and crosses ignore the combinations the points' own definitions rule out.
- **Unreachable bins are yours to decide**: the planner returns a bin no test can reach through the ports with the spec's reason (`TbGroupPlan.coverage_unreachable`);
  code asks you (a testplan question, code `cov_unreachable`, kept until answered). "Leave them out of the coverage" (some stay: `… except <bin>; <bin>`, `*` allowed) writes them to
  `schemas/dv_coverage_excluded.json` (not an input of `tb`: no rebuild), the merge stops counting them and the report lists them; "Keep them" sends your answer
  back to the planner. Those answers change the coverage count only, never the plan's hash, and are no reason to update the whole plan. A claim about a bin some test hit is dropped, each bin is in one
  question (`planning.tidy_cov_questions`), and a bin you left out that a test hits later counts again.
- **Reported**: the verification report has the functional coverage in its summary, per requirement (the lowest of the covergroups that trace to it; below the goal
  makes the requirement `partial`) and in "Not verified" (each group below the goal with its holes, a disagreement with the simulator, no model); the DV spec's
  section `coverage` (code) lists the covergroups and their coverage; the TUI's simulate → **Coverage** tab.

## Test programs: the `prepare` step (`flows/dv/prepare/`, kind `dv_prepare`)

A test that loads software or data (an instruction / data memory image, a program list, the expected results of the ISA simulator, a model's golden export) needs
files the testbench cannot make. `prepare` makes them, after `tb` (it reads the testbench to learn what each test loads, from which folder, in which format) and
before `simulate`; the plain kind only (a UVM testbench loads no programs).

- **The LLM** (stage `prepare`, `md/skill.md` section SYSTEM) sees the spec, the requirements, the test plan and the testbench, never the RTL (`deny_dirs`: `src/rtl`,
  `src/sva`, `build/`). It writes `src/sw/` only: sources, scripts, and a `Makefile`, with whatever tools the design needs (nothing in the step is RISC-V or any other
  IP's). It may read and reuse a reference checkout in `~/.q3tui/tools` (a folder there without `bin/`, given as an extra folder) or write anything from scratch. It
  builds with the in-process tool `build`: code runs the tool role `sw_build` (`make -C {src} -j8 PROG_DIR={out} {tool_vars}`) and answers `clean` or the log's end.
  Its answer (`PrepareResult` in `flows/rtl/lib/models.py`): `prog_dir` (under `build/`, the testbench's default folder), per test the files it reads (files only you
  can provide are `external`, with a question) and the plusargs its run gets (`plusargs`: `+NAME=value`, a file as its name in prog_dir; `plusargs_file`: a file
  the build writes with the ones only the build knows, an address from the link map), and `tools`: every program its Makefile and scripts run (`ToolNeed`: the command name, its Makefile variable, what
  for) — the LLM that wrote the Makefile says which tools the build needs; an answer without the list keeps the last one.
- **Code** builds once more and checks every file exists; a missing one gets a small fix session (`prepare_fix<n>`, the build log and the missing files, up to
  `rtl.max_fix_attempts`). `schemas/sw_manifest.json`: per test `ready` / `missing` / `external` / `not built`, the toolchain used, the problems; an update keeps the entries of
  the tests its answer does not list that are still in the plan (an update answer names the tests it touched). The TUI tab **Programs** shows it. A manifest
  written before tests carried their plusargs makes the step stale (`more_to_do`); its update is asked for them.
- **The plusargs reach the run**: `simulate` (and mutation testing, and the triage's debug reruns) pass a test's plusargs on its run only
  (`simulate.test_plusargs`: a file of prog_dir as its absolute path, then the `plusargs_file`'s line read when the test runs): appended to the `run` role's
  command, or where it puts `{plusargs}`; the `wave` role needs `{plusargs}` in its command (the Synopsys preset has it; a debug rerun of a test with plusargs
  says how to add it otherwise).
- **Tools** (`prepare/toolchain.locate`): code looks for each listed program, and for the build command's: its role in `config/tools.json` (the role named
  after it, or one whose command runs it) first, else `PATH`, every `bin/` under `~/.q3tui/tools` (`$Q3TUI_HOME/tools`), and the folders of the tools already found
  (a compiler's objcopy), the `bin/` folders of the tools installed into the project (`tools/*/bin`), and — also when a role names a program that is not
  there — the usual places a tool is installed by hand (`toolchain.host_dirs`: `/opt/*/bin`, `/tools/*/…/bin` up to three levels, `/usr/local/*/bin`,
  `~/.local/bin`, and every environment variable naming a folder with a `bin/`), before anything is downloaded. The build runs only when all are found, with their
  folders first on `PATH` and `{tool_vars}` = `VAR=<path>` for those with a Makefile variable (a `sw_build` command written before, with `{riscv_prefix}` /
  `{spike}`, still gets those).
- **A tool not found is installed into the project** (`tb.auto_install`, on by default; `project.tools_dir`, `tools/`: gitignored by `q3tui init`, left out of the
  history). A small stage (`prepare_install`; the host's platform and its generic utilities — curl, git, make… — given by code; `WebFetch` to check a release page)
  returns a recipe per tool as data (`models.InstallPlan`: bash steps, the program's path under `$PREFIX`, the tools it needs first): an official prebuilt release
  unpacked into `tools/<name>/`, else the source built with `--prefix`. Code refuses a recipe with root, a system package manager or a path at `/`, runs the steps
  in `tools/<name>/` (`$PREFIX`, `$JOBS`; the tools installed before it first on `PATH`; each step at most `tb.install_timeout_s`; the output in
  `tools/<name>/install.log`), in the order the recipes need, finds the program and records it as its role in `config/tools.json`. A recipe that fails is asked
  for again once with its error (the same session); then the question.
- **What could not be installed is a question for you** (blocking, in the Questions tab, with the install's error; and one for a missing `sw_build` role: add the
  default?): where it is — a path to the program or its folder in your answer becomes its role in `config/tools.json` on the next run (`toolchain.resolve` /
  `set_role`) —, "Install it into the project (tools/)" (the next run tries again), or "Leave the tests that need it blocked" (not asked again, never installed); an
  answer that names no path is asked again, quoting it. Meanwhile the LLM still writes the sources and those tests are `not built` (BLOCKED in `simulate`).
  `q3tui act riscv_tools_setup` is the older RISC-V helper (finds or installs a RISC-V GCC, Spike and dtc into `~/.q3tui/tools`).
- **Update, not re-run**: the step records the hashes of its inputs; with sources already there it lists what changed and asks for only that. Change requests
  scoped to a test (`[prepare:TC-004] …`) come from `simulate`.

**Blocked tests** (`plain/simulate.py`): a failed test whose log names an input file that exists nowhere in the project, or whose files `prepare` has
not made (`sw_manifest.json`: `not built` or `missing`; `unbuilt_inputs` — its log may only say a plusarg is missing), is BLOCKED, by code, and never triaged.
When the flow has `prepare` and its tools, `simulate` hands the missing files to it (a change request scoped to the test, the fix loop runs prepare and simulate
again; the same test at most `pipeline.escalate_after_repeats` times, then a warning). Files prepare listed as only yours, or a prepare without tools: a warning only.

## A failing test is judged (`flows/dv/triage.py`)

`simulate` does not stop at a failing test. A second LLM stage (`dv_triage`, a fresh read-only session that may read the RTL, which the testbench stages may not) decides whose fault each failure is, against the
spec, by the playbook skill `sim-triage` (`flows/dv/skills/`; yours in `config/skills/` wins, as for the rtl flow's `smoke-triage` this is modelled on), and code dispatches the verdict, the way the rtl flow's smoke test does:

| Verdict | What happens |
|---|---|
| `tb_bug` | a change request for `tb`, scoped to each test the verdict names (`[tb:TC-019] …`; `triage.named_tests` reads the triage's ids: `TC-005, TC-063`, `TC-064 c1`, `TC-049, 050, 193-198`; none known → the shared top, with a warning), or to the shared top when the fault is there (`module: top` → `[tb:top] …`: a small session on `tb_top.sv`; the test cases are rewritten only when they use a task, signal or macro whose declaration changed); the UVM kind: the whole step. `simulate` marks its loop: the engine updates `tb`, then runs `simulate` again |
| `rtl_bug` | a change request for the `rtl` step of the flow that owns the RTL (`handoff_flow`, default `rtl`), scoped to the module (`[rtl:<module>] …`). In an unattended run (`pipeline.auto_approve` / `auto_answer`, or `--yes`) the fix loop runs that flow within the run (`engine.hand_to_flow`, same process, lock and event log), then `tb` and `simulate` on the new RTL; bounded by the fix rounds, a fix that keeps coming back (`escalate_after_repeats`, counted only once the RTL changed after it) becomes a question, and a round after which the RTL did not change or the failures did not go down stops with the hand-off for you. Otherwise `simulate` stays failed until you run that flow |
| `prepare_bug` | the program or data the test loads (`src/sw/`, the `prepare` step's: firmware, test programs, golden values) is wrong: a change request for `prepare`, scoped to the test (`[prepare:TC-050] …`); `simulate` marks its loop: the engine updates `prepare` (it changes the sources and builds them again), then runs `simulate` again. Bounded and escalated like `tb_bug` (the wider try: the shared startup code, linker script, Makefile and common routines). Plain testbench with a `prepare` step only, else a question |
| `spec_issue` / `unsure` | a blocking question for you (`spec_gap` / `design_choice`); nothing is changed |
| (the prompt) | the specification and the requirements are the stage's shared context (`Stage.shared`: the same for every triage of the project, read from the prompt cache by the next one — rv32iv: 155k of a 174k-character prompt); the message has the failing tests, what changed and what was handed over |
| (a hand-over without `request`) | `rtl_bug` / `tb_bug` / `prepare_bug` need `request` (what to change): `Verdict` fails validation without it and `run_stage` asks again in the same session; one built without validation is handed over with its summary and evidence as the request — never a question (rv32iv: three `tb_bug` verdicts with evidence and no request became questions with no options, SIM21–23) |

**Evidence from a run before a hand-over** (`flows/dv/debug.py`, plain testbench). Reading the code is where the triage starts, not its proof: on rv32iv_sm it read
the whole path of an illegal flag, found "no wrong gate", and still named a module, which was handed a fix it could not find, round after round. With the tool role
`wave` configured, the triage has debug tools (in-process MCP):

| Tool | What it does |
|---|---|
| `sim_probe(test, scopes, depth, until_ns, from_ns)` | runs one failing test again through the role `wave`, with a waveform dump of the instances named (paths from `tb_top`; depth 1: their signals, 0: all below); `from_ns`: the run goes there without a dump and dumps only from there (a failure late in a long test; the role's script needs the `{start}` placeholder, as in the Synopsys preset); returns the result lines, the dump's id (`D1`, `D2`, …) and its signals |
| `wave_list(dump, pattern)` | the dump's signals matching a pattern |
| `wave_values(dump, signals, start_ns, end_ns)` | each signal's value at the start and its changes in the window (a signal: its full name or the end of it) |
| `wave_find(dump, signal, value, after_ns, nth)` | when a signal takes a value |

**FSDB or VCD**: when the run wrote an FSDB (`{fsdb}`), Verdi's own tools read it (`eda/fsdb.py`: `fsdbdebug` for the signals and the time range, `fsdbreport` for the
values of the window asked for; no VCD is made), in the `wave` role's environment; else the VCD (`{vcd}`) is read by code (`eda/vcd.py`, vendor-agnostic). Both answer the three
tools above alike; an FSDB lists a packed array's elements and a struct's fields one by one. An FSDB without Verdi's tools in the role's modules is said, with what to add.
The Synopsys preset picks by itself: with Verdi set up beside VCS, UCLI dumps an FSDB, without it a VPD that `vpd2vcd` converts; the simv needs
`-debug_access+all`, not Verdi. **Set up** (`debug.with_verdi`): Verdi's tools are found in the role's environment, or with the modules of `tools.debug` /
`tools.simulator` in q3tui.yaml or of any role that loads Verdi; nothing goes into the `wave` role by hand. A `wave` role written before (VPD → VCD) dumps an
FSDB then too: only its dump command changes, for the run; the project's file does not. A command of your own is left alone. Of several instances, one with an index (`gen_l[0].u_l`) is given to the role's Tcl script in braces of its own. **The build the debug runs use**: with a `sim_debug` role (the compile command
with the simulator's debug access; the Synopsys preset has one) they run a second build, `build/sim/tb/dbg/`, compiled from the regression's
filelist the first time a triage makes a dump and again when the sources changed (its stamp against the regression build's) — so the `sim`
role's build, the one every test runs on, needs no debug access (rv32iv, VCS, 341 tests, the same results: 182 CPU minutes with it, 81 without; the longest
test 43 → 17 minutes). Without the role the debug runs use the regression's build, as before; a project whose tools file predates the role is told
once per run (`debug.build_hint`); `q3tui tools add wave` / `sim_debug` adds the roles ([flows.md](flows.md) "Tools by role"). Files: `build/sim/tb/debug/` (D*.log / .fsdb / .vcd). An `rtl_bug`, `tb_bug` or `prepare_bug` hands a fix over only when its
`evidence` names a dump of this triage (the signals, times and values against the spec's; an RTL change request carries it to the owner, a testbench / program one does not: it names the RTL's signals, which the testbench side never sees). One without is asked once more, in
the same session, to show it on a run (or change the verdict); its answer replaces the verdicts it gives again, the others stand; what still has
none becomes `unsure` (a question, nothing handed over). An RTL hand-off names the other modules handed the same failing tests (pending in the owner
flow or in this round: `triage.same_failures_elsewhere`), so one cause seen from two modules is fixed once. `sim_probe`'s `from_ns` dumps a late
window only (the role's script runs `{start}` first). Every debug run is in
`dv_triage.json` (`debug_runs`). Without the `wave` role (and for the UVM kind) the triage judges from the files and logs as before, and says so in the log.

A failing test that **passed before** is judged with what changed since ([history.md](history.md)): `simulate` keeps the version of the project each
test last passed with, and the triage prompt gets the versions since that changed the RTL (which flow and step made them), the other files changed
since and the RTL diff; the module's change request carries its own diff since, so the rtl step fixes the change rather than starting over.

A module a generator made (the rtl flow's `csr` step: `src/rtl/csr/provided.json`) is named in the triage prompt ("Generated RTL"): a bug in it is an `rtl_bug`
like any other (the `rtl` step changes it in place, and the change is kept as a patch that the `csr` step applies again when it generates the module again:
[rtl-flow.md](rtl-flow.md) "Generated RTL: changes as patches"), unless your spec forbids editing it or the rtl option `keep_generated` is on: then it is a
`spec_issue` whose proposal names the choices (fix the generator, allow the change in place, revise the spec to the generated behaviour).

The rounds are bounded (`max_rounds`, else `pipeline.max_fix_iterations`) and counted until the tests pass, you regenerate, or you answer (an answer an unattended run
gave with the default does not count; a round that only asks counts as a round). A fix handed over and coming back again after
`pipeline.escalate_after_repeats` rounds becomes a question, not another round — in an unattended run after one wider try first (what was tried, and where else
to look: a testbench fix goes to `tb_top` and the test), so a run without you ends at the bound instead of asking the same question again and again. The testbench is never changed to agree with the RTL: the spec is the reference. Every verdict is in
`schemas/dv_triage.json` (the **Triage** tab). When the triage cannot run (no credentials), the failure is reported as it was.

## Inputs, outputs, folders

| Where | What |
|---|---|
| `spec/`, `schemas/structured_spec.json`, `schemas/final_config.json` | The inputs of `testplan`: the spec flow's results (the testbench sees only these). |
| `src/rtl/` | The released RTL, the DUT: read by code only, by the last phase of `tb` (top, ports, parameters, files). It comes from the [rtl flow](rtl-flow.md). |
| `src/tb/` (`project.tb_dir`) | The testbench: plain SystemVerilog files (`tb_top.sv`, `tests/`, `run.sh`), or the UVM scaffold, the integration (wrapper, `filelist_dut.f`) and the tests. |
| `schemas/` | plain: `test_plan.json` (`testplan`), `selected_testplan.json` (`tb`). UVM: `testplan`: `golden_manifest.json`, `verification_contract.json`, `dv_review.json`, `questions/testplan.*`. `tb`: `tb_architecture.json`, `vip_integration.json`, `dv_worklist.json`, `dv_validation.json`, `dut_integration.json`, `dv_tb_evidence.json`. `prepare`: `sw_manifest.json`. `simulate`: `dv_evidence.json`, `dv_triage.json`, `dv_test_results.json` (plain: every test's status, live), `dv_check_activity.json` (plain), `dv_coverage.json` (plain: each test's coverage bins). `dvspec`: `dv_spec.json`, `dv_coverage_model.json`. `testplan` (plain): `dv_coverage_excluded.json`. `signoff`: `dv_mutation.json`, `dv_verification_report.json`. |
| `reports/` | Rendered by code: `dv_review_report.md` (`testplan`); `tb_architecture.md`, `dut_conformance_report.md` (`tb`); `dv_test_results.md`, `dv_coverage.md` (`simulate`); `dv_mutation.md`, `dv_verification_report.md` (`signoff`). |
| `src/sw/` | The test programs `prepare` writes (sources, scripts, Makefile); built into its `prog_dir` under `build/` (`build/sw/sw_build.log`). |
| `build/sim/` | Compile and simulation logs (`tb_uvm/*.log`); `mutate/<id>/` the mutants' RTL copies, compiles and runs (`signoff`) |

## Independence (enforced)

The testbench is built from the spec alone: the RTL is a black box. Every LLM stage of the flow runs with `deny_dirs` on the RTL (and on `sva/`, the old model and
architecture folders); the RTL stages of the rtl flow, in turn, never see `src/tb/` and `src/sva/`. The RTL is read by code after the verification contract is frozen,
in the last phase of `tb`; a spec / RTL difference is reported as a conformance finding, never adapted to (rules DUT-DV-001..031,
`flows/dv/tb/rules/vlsit_dut_dv_rule.md`). Run the flow with `session: fresh` (the default): no stage shares a session that has seen the RTL.

## Config and tools

- **Settings → `tb`** (the flow's add-on, `flows/dv/addon.py`; also the assistant): testbench kind, VIP location (optional), VIP kind, VIP revision, VIP environment variable, RTL folder,
  DUT top module, smoke test, semantic scope. They are saved flat to `pipeline.step_options.tb` in `q3tui.yaml` (`testbench`, `vip_path`, `vip_kind`, `vip_revision`, `vip_env`,
  `rtl_dir`, `top`, `smoke_test`, `scope`). **The VIP is optional**: a simple IP has no protocol interface to drive with one. `testplan` never waits for it (it only tells the contract stage whether a VIP is there: with none,
  no interface gets the stimulus agent `vip_master`). `tb` uses it when it is set (a VIP that is set must exist) and waits, naming the interfaces, only when the contract has an interface
  driven by a protocol VIP and none is set.
- `pipeline.step_options.tb.uvm_vip` (the nested group, for what the dialog does not have): `vip` (path, kind, revision, env, config), `standards`, `integration`
  (`rtl_dir`, `top`, `incdirs`, `defines`, `simulator`, `smoke_test`, `param_map`, `port_map`), `semantic.scope` (`smoke` | `all`). The flat options are laid over the
  group (a value set in the dialog wins).
- `tb:` section of `q3tui.yaml`: `max_fix_attempts` (3), `max_turns` (30), `parallel` (4), `review_rounds` (1), `mutants` (20), `mutation_threshold` (0.85),
  `mutation_hand_back` (true), `coverage` (true), `coverage_goal` (100), `coverage_rounds` (3), `rigor` (`normal` | `strict`), `rigor_rounds` (12), `verify_votes` (3), `rigor_piece` (24), `stream` (false), `first_wave` (3), `wave_tests` (6), `batch_groups` (1); the TB tab of the settings dialog. `project.tb_dir` (default `src/tb`).
- **The simv is the RTL as it is now** (plain). The RTL is an input of `tb` (its writers never see it — `deny_dirs` — and skip their LLM stages by their own hashes, which
  leave the RTL out): a changed RTL makes `tb` stale and compiles it again, without writing the testbench again. Each compile that passes stamps the sources it was built
  from (`build/sim/tb/compiled.json`: the hash of the RTL filelist's files and of `src/tb/`); `simulate` compiles again first when they changed since (an RTL changed by
  hand, or no stamp), and fails ("run step tb") when that compile fails. On rv32iv_sm `tb` stayed "up to date" after the rtl flow's fix, and ten rounds ran a simv older
  than the fix.
- Tool roles (`config/tools.json`, see [flows.md](flows.md) "Tools"): plain: `sim` (compile `tb_top` with the RTL; its log is read by the `parse` of the role) and `run` (run the simv with `+TC={tc}`; both use `{workdir}` for the simv, so `signoff` compiles and runs each mutant in its own folder); UVM: `sim_uvm` (compile with the VIP and the RTL) and `run_uvm` (run one UVM test): VCS; `prepare`: `sw_build` (make), `riscv_gcc`, `iss` (Spike), see above. `q3tui tools init`
  writes templates. Tests that need real VCS are skipped unless it is set up (`Q3TUI_VCS_MODULE`).

## TUI (`flows/dv/panels.py`)

Read-only tables over what the steps wrote, before the usual Files / Questions tabs. The hint above a table turns into a warning when something needs you.

| Step | Tab | Rows (from) | Warns when |
|---|---|---|---|
| `testplan` | **Tests** | each test: id, name, kind (plain: with its number of cases and `random`), number of REQs, description (the contract's tests, or the plain test plan); the detail pane has the REQs and the case table. Plain: by plan group, a header row per group, folded at first (enter / space folds or unfolds one, `[` all, `]` none); a header's detail is the group: its REQs, controls / live settings / random domains / shares, its matrix cells (missing ones listed), the n/a cells with their reasons, the plan review's findings on its tests |  – |
| `testplan` | **Requirements** | each requirement: category, status (planned / open / blocked / not_observable / …), the tests that check it (the contract's, or the spec's with the plan's coverage) | a requirement is open, blocked or draft (answer on the Questions tab) |
| `tb` | **Test cases** | plain: each test case: selected, compile ✔ / ✘, file (`selected_testplan.json`), folded by plan group as on Tests | a selected test case does not compile |
| `tb` | **Regions** | each region of the testbench the agent (or you) implement: kind, owner, done (`dv_worklist.json`) | regions are still open |
| `tb` | **Conformance** | where the released RTL differs from the contract, and the validation findings (`dut_integration.json`, `dv_validation.json`) | a finding has severity error |
| `prepare` | **Programs** | each test that loads files: ready / missing / external / not built, the files (`sw_manifest.json`) | a test's files are not ready |
| `simulate` | **Tests** | plain: every selected test: PENDING / RUNNING (with its time so far, yellow past 1.5× its estimate) / PASS / FAIL / TIMEOUT / BLOCKED / ERROR / NOT_RUN, the estimate (**Est.**: its time in the run before), the result of the run before, the note; a line with the counts and the time left (the estimates of the running and pending tests on the run's slots, in their start order; a test without an estimate counts as their median) (`dv_test_results.json`, rewritten as each test starts and ends; the plan's tests not run yet: `–`) | a test did not pass |
| `simulate` | **Coverage** | plain: functional coverage, folded by covergroup (a header per group: its coverage, never sampled, its REQs): each coverpoint / cross with its bins hit, coverage and holes; the detail has its bins with their values, the hits over every passing test, the holes, the bins you left out; a group's detail has its event, the tests that sampled it and its holes; a line with the score (`coverage.current`: the model, `dv_coverage.json`, your exclusions) | a group is below the goal |
| `simulate` | **Evidence** | each run: status read from the log, UVM_ERROR / UVM_FATAL, log (`dv_evidence.json`) | a run is not PASS |
| `signoff` | **Requirements** | each requirement: verified / partial / failing / not_run / uncovered / excluded, tests passed, mutation score, mutants (`dv_verification_report.json`); the detail pane has its tests and what was not verified | a requirement is failing, uncovered or partial |
| `signoff` | **Mutants** | each mutant: requirements, caught / survived / not_compiled (equivalent), the test that caught it, the bug; the detail pane has the edit and the review; a line with the score (`dv_mutation.json`) | a bug survived that is not equivalent |
| `simulate` | **Triage** | each judged failure: verdict, where it goes, RTL module, summary (`dv_triage.json`) | an RTL bug, a spec issue or an unsure verdict waits for someone |

The tables are empty (with a note on what writes them) until the step has run.

## Gates

`parse` and `testplan` are human (gate 1, and the review of the contract); `config`, `tb`, `prepare` and `simulate` sign themselves when their checks pass;
`signoff` is human (the sign-off of the verification report) (gate modes: `pipeline.gate_modes`).

## Not in this flow

- Importing testbench / test files: the importer sorts them (`core/importer.py` kind `tb`), but the flow does not take them yet, so they are reported as not imported.
- Formal and code coverage closure (functional coverage: see "Functional coverage" above), `sva`, `verify` and `doc` of the former VLSIT flow: no assertions step, no RTM, no generated specification
  document (the verification report says formal proof and code coverage were not run). Mutation testing and the report: `signoff`, plain testbench only.
