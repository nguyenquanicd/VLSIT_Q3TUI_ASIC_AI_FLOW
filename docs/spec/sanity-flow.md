# The Sanity flow (`sanity`) — LINT, CDC, RDC and GCA, each lane as five shared tasks

A built-in folder flow (`q3tui/flows/sanity/`, `pipeline.flow: sanity` or `q3tui --flow sanity`) that takes the RTL the rtl flow produced
(`src/rtl/`, read only) and the SDC the FPGA and ASIC flows share (`constraints/sdc/`), runs static lint, clock-domain and reset-domain crossing
analysis with Synopsys VC Static, and settles every violation: a waiver with its evidence, or what removes it (an RTL fix, a spec decision, an SDC
request), or a question for you. Built as **workflow → step → task**, like the ECO flow (`flows/sanity/TASKS.md`): the steps are the lanes, the
tasks are the flow's (`flows/sanity/tasks/<task>/task.py`, `prompt.md` when the task has a prompt of its own), and a lane lists the tasks it
uses (`Step.tasks`). The spec and rtl flows are untouched.

```
lint [gate: human] ─► sdc ─► cdc [gate: human] ─► rdc [gate: human]
                         └─► gca [gate: human]   (needs the asic flow's netlist)

in each lane:   env_setup ─► run_sanity ─┬─ tool error ───────────────► env_setup (bounded: options.max_rounds)
                                         ├─ violations ────────────────► add_waiver ─┬─ every violation waived ─► run_sanity (with the waivers)
                                         └─ clean ─► summary                        └─ cannot be waived ───────► handoff (you are asked)
```

| Step | Kind | Tool role | Its environment |
|---|---|---|---|
| `lint` | `sanity.lint` | `vc_lint` (`check_lint`, goal `options.goal`, default `lint_rtl`) | the script only: no SDC, no AI-decided setup |
| `sdc` | `sanity.sdc` | — | the SDC both flows share (below): what `cdc`, `rdc` and `gca` read |
| `cdc` / `rdc` | `sanity.cdc` / `sanity.rdc` | `cdc` / `rdc` (`check_cdc` / `check_rdc`) | the shared SDC and the setup (`schemas/sanity_setup.json`, below "The setup"), shared by both |

| Task | Does | Writes |
|---|---|---|
| `env_setup` | checks that the lane's environment is there and fits the design (the RTL, the SDC and the spec it was decided from: `key`), else decides it again: one read-only LLM stage (`tasks/env_setup/prompt.md`), checked by code and a dry run of the tool. Decided again only when it is missing, the design changed, you sent a change request to the lane, or `run_sanity` came back with the tool's errors. The script is code's template filled with it (the AI decides data, never Tcl) | `schemas/sanity_setup.json`, `reports/sanity_setup.md`, `build/sanity/<role>_setup.tcl` |
| `run_sanity` | the tool on the script; every fatal, error, warning is a violation. The report of the same design and script is kept (no tool run). A tool error goes back to `env_setup` with the tool's messages; a missing tool fails the lane. With every violation waived: the tool again with the waivers sourced, and nothing may be left | `schemas/<role>_report.json`, `build/sanity/<role>_waive.tcl`, `schemas/<role>_check.json` |
| `add_waiver` | one decision per violation: read-only LLM stages (`Read`, `Grep`, `Glob`; `tb/`, `sva/` denied; the lane's `md/skill.md` is the reviewer's prompt) propose it with the evidence; your mark (waive / cannot be waived) wins | `schemas/<role>_waivers.json` |
| `handoff` | what cannot be waived, to the flow that owns it — only when you say so (the gate's offer, `sanity_handoff`) | change requests of the owner flow, `constraints/sdc/extra.tcl` |
| `summary` | the result for reading: overview → by kind → every open issue, and the full table | `reports/<role>_summary.md`, `reports/<role>_report.md` / `.csv` |

What each task did in the lane's last run (done / skipped / waiting / handed / failed) is `schemas/sanity_tasks.json` (the Tasks tab). A lane runs to
its end every time (the engine's rule: a step does not pause): what waits for you leaves it at its gate, your answer or mark makes it stale, and
the next run keeps what still fits — the environment, the report, the decisions — and goes on from there.

Top module: `options.top` or `schemas/structured_spec.json` `metadata.top_module`; file list `src/rtl/filelist.f`. A missing tool, or a run that wrote
no report, fails the lane ("not run"); it never passes. No violation: no LLM call for the waivers.

## The shared SDC

The analysis reads `constraints/sdc/sdc.tcl`, the same file the FPGA and ASIC flows use (`read_sdc`). The `sdc` step is their step:

- With `constraints/sdc/sdc.json` (or none and no `constraints/sdc/sdc.tcl`): the FPGA flow's rendering (`sdc_show`, `sdc_set`, `sdc_add`, … work here too).
- With your own `constraints/sdc/sdc.tcl` and **no** `constraints/sdc/sdc.json`: used as it is; nothing is generated or overwritten.

Resets: `create_reset` for the resets of sdc.json, else the reset inputs of the RTL's top (pyslang), `options.resets` wins. Clocks of an sdc.json without
clock groups become one asynchronous group each; a hand-written SDC is trusted for its own groups. `options.extra_tcl` adds lines after the SDC.
Every `constraints/sdc/*.tcl` is an input of the analysis, the review and the check: changing the SDC runs them again.

## The violation table

`reports/<role>_report.md` (and `.csv`), written by the lane's `summary` task (and by a hand-off): **No.** (V1…), **Name** (the tool's tag), **Severity**, **Description**,
**Waived** (Yes / No), **Comment**. The Comment says why a
violation is waived (the rule and the cited evidence, or `designer:` your reason), or what happens to it (the RTL fix and whether it was handed off, the spec question, the SDC
request, the question for you and your answer).

## The waivers (task `add_waiver`)

Every violation gets exactly one decision, the AI's proposal first:

| Action | Meaning | Then |
|---|---|---|
| `waive` | safe, under a knowledge rule whose conditions were all verified and cited (`rule`: K3, U1, …) or by a design reason with its evidence | a `waive_cdc` / `waive_rdc` command in `build/sanity/<role>_waive.tcl`, sourced by `run_sanity` once every violation is waived. A waiver the report cannot express (no objects named) becomes an `ask`, never an assumption |
| `fix_rtl` | the RTL is unprotected (the usual answer for a structural problem): one module, the smallest structural change, reusing the synchronizers the design already has; the review checks that it removes the violation and creates no new crossing | scoped change request `[rtl:<module>] …` for the owner flow's `rtl` step |
| `spec` | only when the spec text is missing, ambiguous or contradicts what the design must do (not to restate what the RTL should already do); `change` is the exact new requirement text | change request for the owner flow's `spec` step, asking to change only the affected requirements |
| `sdc` | a constraint is missing or wrong in the SDC (e.g. a `set_max_delay` on a data path, a clock group, a reset input delay) | the exact SDC command(s) in `sdc_request` and a question; `sanity_handoff` adds plain constraint commands to `constraints/sdc/extra.tcl` (see Hand-off); anything else stays yours |
| `ask` | a condition cannot be verified, no rule covers it | one question for you with 2–4 suggested answers |

`sdc` and `ask` are engine questions (the Questions tab, the picker, `Ops.answer`); open ones hold the gate (`pending_reviews`; `--yes` or auto-approve passes
it and the items stay open). Your answer is saved in `reviews/<role>_answers.json` (by a stable id of the violation: its tag and objects), makes the review
stale, and is given to the LLM as settled. To satisfy an SDC request, change the SDC (`sdc_add what=exception text='max_delay from=A to=B value=15'` when the
SDC is sdc.json's, or edit your file): the analysis runs again on the new SDC.

Changes propagate as updates: a decision stays while the RTL, the SDC and the knowledge it was made on are unchanged; only new violations and the ones
waiting for you go to the LLM again (`options.batch`, default 40 groups per call).

**Groups** (`lib/waivers.py` `groups`, `group_command`). The tool reports one violation per object, so many are the same case (OpenTitan PWM: 34
`RDC_CORRUPT_OBSERVED` from 34 sources into the one resetless snapshot `reg_snap`). Violations with the same tag that differ in exactly one piece of
what a waiver names (RDC: one word of the message; CDC: the `-from` or the `-to` object) are a group, largest first:

- The review sees a group once: its first violation, and the members with their object. Its decision applies to every member; a member that
  differs gets its own decision. Each member keeps its own item (table, check), marked `group` (the first one has `members`).
- A group's `ask` / `sdc` question is asked once (the first violation's): your answer is the members' too. A group's `fix_rtl` / `spec` is handed off
  once, naming the other members; they share its hand-off.
- The waived members of a group get one waiver, a glob: the varying piece as its common prefix `*` common suffix
  (`waive_rdc -add W_V2_34 … -msg {… at u_pwm_csr/* due to reset i_preset_n is observed at u_pwm_csr/reg_snap/Q\[283:0\] …}`). It is written
  only when it matches exactly those violations among all of the report's (of that tag); otherwise each is waived on its own. A CDC object glob
  whose `*` would cross a `/` is not written. `<role>_check` counts as before: the same violations must be waived, nothing more.
- Checked on PWM with VC Static X-2025.06: 39 RDC waivers → 5, the same report after the check.

### Your marks

The Waivers tab (`w` / `n` / `u`), `q3tui act sanity_mark lane=cdc ids=V2 mark=waive reason='…'` or the assistant: a mark on a violation wins over the
AI's proposal. It is kept in `reviews/<role>_marks.json` by the violation's stable id (a reset keeps it) and is an input of the lane: it runs again.

| Mark | Meaning | Then |
|---|---|---|
| `waive` (the reason is required: it is the waiver's comment in the tool) | the designer waives it | a waiver as it is, rule `designer`, no LLM. One the tool's report cannot name by command becomes a question |
| `no_waive` (the reason is optional) | it cannot be waived | the review is told so (settled) and proposes what removes it (`fix_rtl` / `spec` / `sdc`); a review that would still waive it becomes a question. The gate then offers the hand-off, and the request carries your reason |
| `clear` | no mark | the AI's proposal stands again |

A mark on a group's first violation marks its members. You judge the AI by its proposals: each waiver cites its evidence (file:line, signal) in the
detail pane and in the table's Comment.

### Knowledge

| File | Holds | Owner |
|---|---|---|
| `q3tui/flows/sanity/cdc/md/knowledge.md` | built-in CDC rules `K1`…`K5` (valid / data, quasi-static, Gray counter, convergence of error flags, compare-before / after): pattern, conditions, evidence, when to ask | the flow |
| `q3tui/flows/sanity/lint/md/knowledge.md` | built-in lint cases `L1`…`L5` (unused interface input, unconnected output, harmless width mismatch, generated code, a constant by parameter) | the flow |
| `<project>/config/sanity/<role>_knowledge.md` | the project's cases `U1`…; they win over the built-in ones (there are no built-in RDC rules) | you |

A rule applies only when **all** its conditions are verified in the RTL, the SDC and the spec and cited. Both files are inputs of the review.

## The TUI panels

`flows/sanity/panels.py` gives each lane three tabs before Files / Questions / Log, over the JSON the tasks write, from the overview to the detail:

| Tab | Shows |
|---|---|
| **Summary** | the lane at a glance: result, found, waived (by the AI / by you), cannot be waived (RTL / spec / SDC, handed off), waiting for you, open after the waivers; then one row per kind of violation (found / waived / open). The detail of a row: the summary report, or the violations of that kind |
| **Waivers** | every violation with the AI's proposal, your mark and where it stands, what needs you first (waiting → to hand off → handed off → waived). The detail: the tool's fields, the proposal with its evidence, the fix or the question, your mark. `w` waive (asks your reason, the AI's as the start) · `n` cannot be waived · `u` clear · `h` hand every fix off, `H` the highlighted one (then the TUI switches to the owner flow). The hint turns urgent while something waits |
| **Tasks** | the lane's tasks in order and what each did in the last run |

`sdc` has the FPGA flow's SDC editor (the same files).

## Hand-off

`sanity_handoff` (task `handoff`: `q3tui act sanity_handoff [ids=V1,cdc:V2]`, the assistant, the gate's offer after you approve — nothing leaves
without you) sends every `fix_rtl` and `spec` decision to `options.handoff_flow` (default `rtl`, per lane) as change requests — each with the
violation as the tool reported it, where its report and the tool's log are, the fix with its evidence, and your reason when you marked it not waivable — the way `asic_handoff` does; that flow updates the RTL and this flow's analysis
is stale and runs again. An `sdc` decision whose `sdc_request` is only allowed SDC constraint commands (`EXTRA_COMMANDS`, docs/spec/fpga-flow.md) is applied here: the
lines are added to `sdc.json: extra_tcl` and rendered to `constraints/sdc/extra.tcl`, the decision is marked handed off to `sdc`, and the analysis runs again on the changed SDC. It needs `sdc.json`:
with a hand-written SDC (no `sdc.json`) the request stays yours, and so does anything that is not a plain constraint command. Questions (`ask`) are never handed off. The hand-off is recorded in the decision and in the table, not as an edit of the step.

## Memory

What was tried is kept by code, not in a chat session (`lib/memory.py`, `.q3tui/sanity/handoffs.json`, keyed by the violation's stable id).

- Every RTL, spec or SDC request handed off is recorded.
- The waiver review is told, per violation that is still open, what was already tried and what it decided before the RTL or SDC changed
  ("Already tried for this violation …", "Your earlier decision for it …"). An unchanged violation keeps its decision unless the review cites a reason.
- A request that was already sent (same text), or a third RTL / spec request for the same violation, is not sent again: the decision becomes a
  question for you (`ask`, with the earlier attempts and three options).
- A `fix_rtl` whose own reason cites a requirement it would go against (`REQ-…` with "conflicts / contradicts / forbids / violates") becomes a
  `spec` decision: the requirement is decided first.

## The fix loop

`q3tui --flow sanity loop [--owner FLOW] [--max-rounds N] [--max-cost USD] [--restore-best]` (`core/loop.py`; unattended, `auto_answer`) repeats:
the analysis flow (analysis + review), `sanity_handoff`, the owner flow (`options.handoff_flow`, default `rtl`: it updates the RTL), the analysis again.
A round is measured by the violations still open after the waivers (`open` in `schemas/<lane>_check.json`, all lanes). It stops when nothing is open
(`clean`), when a round is not better than the best one (`no improvement`: a regression is never followed), when nothing can be handed off, when a flow
ends in a failure, at `--max-cost` dollars spent by the loop, or after `--max-rounds` (default `pipeline.max_fix_iterations`). The RTL of the best round is kept
in `.q3tui/loop/best_rtl/`; `--restore-best` puts it back (what it replaces is backed up; the restored files count as your own edits). The table printed at the end shows the
open and found counts and the cost of each round.

## The constraint lane (`gca`)

Synopsys Galaxy Constraint Analyzer (`pt_shell -constraints`, role `gca`, license GalaxyConstraint) checks the SDC itself: clocks, exceptions, I/O delays,
loads, driving cells, case analysis. It reads a mapped netlist, not RTL.

- **Netlist:** `schemas/asic_synth.json` names it with its libraries. It is used only when the synthesis passed and read the RTL as it is now (`rtl_sha`); an SDC
  edit does not need a new one.
- **Without one:** the lane asks whether to run the `asic` flow (up to `asic_synth`) inside this step. Until you say yes, or when the tool is not installed, the
  lane is **NOT RUN**: `gca_check.json` has `not_run`, every report says so, and it is never counted as clean. The other lanes go on, the decisions of the last
  real run are kept, and the fix loop compares only the lanes both rounds ran.
- **Errors block, warnings do not** (`Step.blocks`): `open` counts errors that are neither fixed nor waived; warnings left as they are count in `warnings`. A warning the review
  decides is an RTL bug (`fix_rtl`: GCA reports a register clocked by a data signal as a warning) is open like an error. For the
  other warnings the review would fix (`spec`, `sdc`), the lane asks: hand them off (sent at once), or keep the result as it is. Without an answer, and in an
  unattended run, they are not sent. What was handed to the spec is decided again when the spec changes (every lane): a value it states now becomes an `sdc` request.
- **Report and waivers:** the script writes every violation itself (`lib/script.py` `GCA`), in the format `lib/vcstatic.py` reads. A waiver finds its violation by
  rule and message, and is created from that violation's own objects (`create_waiver` takes collections, not names).
- **Hand-off:** as in the other lanes: `sdc` to `extra.tcl`, `spec` and `fix_rtl` to their steps. The reviewer may not choose a number (load, driving cell, delay):
  the spec or the SDC states it, or it asks; the `spec` request forbids the spec step to fill one in. The `sdc` step takes the output load and the input
  transition from the spec when it states one value for all ports ("output load of <n> pF", "input transition of <n> ns"; `sdcmod.env_from_spec`); the spec
  template asks for both, so a new design does not start with an error per port. Values that differ per port come through the review's `sdc` requests. `extra.tcl` only adds commands; a constraint to remove or change stays yours.
- **Tool role:** a project set up before this lane has no `gca` role; the lane then uses its `sta` / `eco_sta` role when that is `pt_shell`.

## Tools

Roles `vc_lint`, `cdc`, `rdc` and `gca` (`config/tools.json`; `vc_lint` and not `lint`: the rtl flow's `lint` role is another tool; the template (`presets/flows/sanity.json`) runs `vc_static_shell` from PATH; a given install is the role's `cmd` (full path) and `env` (`VC_STATIC_HOME`): docs/user_guide.md#setting-up-the-eda-tools-for-your-site. Do not load a VCS module for these roles when its own `vc_static_shell` needs libraries your machine lacks, or overrides `VC_STATIC_HOME`), used only when the
project defines no such role. `build/sanity/<role>_setup.tcl` (after the examples of `doc/vcst/examples/CDC`, `RDC`):

```tcl
cd <project root>
set_app_var enable_cdc true                  ;# enable_rdc for rdc
analyze -format sverilog -vcs "-f src/rtl/filelist.f"
elaborate <top>
read_sdc constraints/sdc/sdc.tcl                         ;# the shared SDC
create_reset -sense low i_rst_n              ;# (resets: above)
configure_rdc_corrupt -report_rdc_on_cdc true   ;# rdc only
check_cdc                                    ;# check_rdc
source build/sanity/cdc_waive.tcl                  ;# only in run_sanity's run with the waivers
report_violations -app CDC -verbose -file <work>/cdc_violations.rpt    ;# rdc: report_rdc -list -limit 0 -include_compressed -no_summary -hide_id -file … (compressed items too: the tool folds similar ones)
```

The violations are read from that report (`lib/vcstatic.py`, both report formats), not from the log; infos are counted and dropped. A CDC waiver is the tag plus
the objects (`-from` / `-to`, or the convergence point): VC Static numbers violations per run, so a waiver by `-id` would hit the wrong ones. An RDC waiver is
the tag plus the message. A lint waiver is the tag plus the file and the line (`waive_lint -filter {Module == … AND FileName == … AND LineNumber == …}`).

The lint script (after `doc/vcst/examples/LINT/lint_rtl_goal`; checked on VC Static X-2025.06): `set_app_var enable_lint true`,
`configure_lint_setup -goal <options.goal>`, analyze, elaborate, `options.extra_tcl`, `check_lint`, the waivers, `report_violations -app {lint} -verbose`.

`schemas/<role>_check.json` is what is open after the waivers (`q3tui loop` and the ECO flow's verify read it). While something is not waived it is
counted without a run (`verified: false`): those violations go to `handoff` or wait for you. Once every violation is waived the tool runs again
with the waivers (`verified: true`) and the result is compared by that same signature: a different count, a waived violation still reported, or a
waiver that cannot be written fails the lane. The same waivers on the same report are not run twice.

## A VC Static lock a crashed run left

VC Static keeps `vcst_rtdb/session.lock` in the step's working folder while it runs and refuses to start while one names a session ("Another session
is already running…"). A run that crashed leaves it (rv32iv_sm: the RDC check after a segfault, and every later run stopped there). Before the analysis
and the check run the tool, the lock is read (`lib/vcstatic.clear_stale_lock`): when the process it names is not running on this host it is removed and
the step's log says so; a live session, another host's, or a lock that cannot be read is left as it is.

## Black boxes (`options.blackbox`)

`options.blackbox` of the `cdc` / `rdc` step (module names) writes `set_blackbox -designs {…}` before `analyze`: those modules are black boxes, only
their ports take part. For big memories (an array of flops with no reset, a RAM model): rv32iv_sm's 2 Mbit DMEM took RDC to a 48 GB peak on a 47 GB
machine and crashed it. It is part of the step's staleness (the analysis, the waiver review and the check run again), and it is an option the tool
fix may set (`tool_fix_options`: an unattended run's `tool_fix` and the TUI's assistant are told, with the memory the tool needed before).

## The setup (task `env_setup`, lanes `cdc` and `rdc`)

The quality of the setup decides the quality of the analysis: a missing reset or quasi-static signal gives false violations, a wrong one hides a
real bug, and a memory analysed flop by flop can take the tool past the machine (rv32iv_sm: RDC peaked at 48 GB on its 2 Mbit DMEM). One read-only
LLM stage (`sanity_setup`, `tasks/env_setup/prompt.md`; `tb/`, `sva/` denied) decides, each with its evidence (a spec section, file:line of the RTL), from
the facts code gives it — the top's ports (pyslang), the modules' unpacked arrays, the SDC's clocks and resets, the memory the tool needed in earlier
runs (`tui/failures.memory_peaks`):

| Decision | VC Static command (code writes it, lib/setup.py) | Where |
|---|---|---|
| resets: port, active low / high, async / sync | `create_reset -async\|-sync -sense low\|high <port>` (replaces the resets guessed from the SDC / RTL; `options.resets` wins) | after the SDC |
| black boxes: memories with no reset, models | `set_blackbox -designs {…}` (with `options.blackbox`) | before `analyze` |
| … and the clock of their pins (empty: the only clock) | `set_output_delay` / `set_input_delay -clock {…} 0 [get_pins {…}]` on every instance's data pins (code finds the instances and the pins, not the clocks / resets, with pyslang: `blackbox_pins`) — else every pin is `SETUP_BBOXPIN_UNCONSTRAINED` | after the SDC |
| quasi-static signals: configuration written before start, then held | `create_static -name {u_inst/signal}` (`u_inst.signal` written with `/`) | after the SDC |
| constants: test / mode inputs tied in operation | `set_case_analysis 0\|1 [get_ports {…}]` | after the SDC |
| reset synchronizers of the design | `set_rdc_synchronizer -sync_cell {…} -min_depth n -max_depth n` | RDC only |

Code checks every name (the RTL's modules, the top's inputs), then elaborates once with the commands, no check (`setup_dry.tcl`, the `cdc` role):
the tool's own errors (`TCL_COMMAND_INVALID … design object not found`) go back to the same session, two fix rounds; what stays wrong is left out,
never passed to the analysis. An error the dry run did not see — the real run failing — comes back from `run_sanity` with the tool's messages, bounded by
`options.max_rounds` (default `pipeline.max_fix_iterations`); an environment the AI cannot change any further fails the lane with the tool's error.
The setup is decided once for both lanes (RDC keeps what CDC decided while the RTL, the SDC and the spec are the same), is an input of `cdc` and `rdc`
(a change — yours too: it is a file you may edit — runs both again), the starting point of its next run (it changes
only what the RTL, spec or SDC changes since make wrong), and the waiver review is shown the lines it adds after the SDC. Reset ordering
(`create_reset_scenario`) and CDC synchronizer cells (`set_sync_attribute`) are not in it yet.
