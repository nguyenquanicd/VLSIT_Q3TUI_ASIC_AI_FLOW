"""The Tcl script of a VC Static run (after the examples of `doc/vcst/examples/CDC` and `RDC`): analyze, elaborate, the shared SDC, the
resets, the check and the reports. Written by code each run (`build/sanity/<role>_setup.tcl`); `options.extra_tcl` adds lines of your own after the SDC;
`options.blackbox` (module names) makes those modules black boxes before the analysis: a big memory's array (rv32iv_sm's 2 Mbit DMEM) took RDC to
49 GB and crashed it — only its ports matter for crossings."""

from __future__ import annotations

import re
from pathlib import Path

SETUP = """# {role} setup of `{top}`, written by Q3TUI (step {role}) from the RTL and the shared SDC: it is rewritten every run; put lines of your own in options.extra_tcl.
cd {work}
set_app_var enable_{role} true
{blackbox}analyze -format sverilog -vcs "-f {filelist}"
elaborate {top}
read_sdc {sdc}
{groups}{resets}{setup}{extra}{config}check_{role}
{waive}{reports}
quit
"""
LINT = """# lint setup of `{top}`, written by Q3TUI (step lint, task env_setup) from the RTL: it is rewritten every run; put lines of your own in options.extra_tcl.
cd {work}
set_app_var enable_lint true
configure_lint_setup -goal {goal}
{blackbox}analyze -format sverilog -vcs "-f {filelist}"
elaborate {top}
{extra}check_lint
{waive}{reports}
quit
"""
REPORTS = {
    "lint": "report_violations -app {{lint}} -verbose -file {work}/lint_violations.rpt",
    "cdc": "report_violations -app CDC -verbose -file {work}/cdc_violations.rpt",
    "rdc": "report_rdc -list -limit 0 -include_compressed -no_summary -hide_id -file {work}/rdc_violations.rpt",
}
CONFIG = {"rdc": "configure_rdc_corrupt -report_rdc_on_cdc true\n"}  # (the tool: RDC on asynchronous paths is off by default)
_LOW = re.compile(r"(^|_)(n|b)$|rst_?n|resetn|^n_", re.I)


def reset_lines(resets: list[str]) -> str:
    """`create_reset` for the resets of constraints/sdc/sdc.json: low-active when the name says so."""
    return "".join(f"create_reset -sense {'low' if _LOW.search(r) else 'high'} {r}\n" for r in resets)


def group_lines(sdc: dict) -> str:
    """Every clock of constraints/sdc/sdc.json its own asynchronous group (what a CDC check needs), unless the SDC groups them already."""
    names = [c["name"] for c in sdc.get("clocks") or []]
    if sdc.get("clock_groups") or len(names) < 2:
        return ""
    return "set_clock_groups -asynchronous " + " ".join(f"-group {{{n}}}" for n in names) + "\n"


def absolute_filelist(filelist: Path, root: Path, work: Path) -> Path:
    """`<work>/rtl_abs.f`: the project's filelist with absolute paths, so the tool can run in the work folder (it writes
    `elab_summary.rpt`, `.vcstPref` and its session folders into its working directory, which must not be the project folder)."""
    out = []
    for line in filelist.read_text().splitlines():
        t = line.strip()
        if not t or t.startswith(("//", "#")):
            out.append(line)
        elif t.startswith("+incdir+"):
            out.append("+incdir+" + str((root / t[len("+incdir+"):]).resolve()))
        elif t.startswith(("+", "-")):
            out.append(line)
        else:
            out.append(str((root / t).resolve()))
    work.mkdir(parents=True, exist_ok=True)
    dest = work / "rtl_abs.f"
    dest.write_text("\n".join(out) + "\n")
    return dest


def blackbox_lines(modules) -> str:
    """`set_blackbox` for the modules of options.blackbox (a list, or names separated by spaces / commas); before analyze (the tool's order)."""
    names = [m for m in (re.split(r"[\s,]+", modules) if isinstance(modules, str) else [str(x) for x in modules or []]) if m.strip()]
    return f"set_blackbox -designs {{{' '.join(dict.fromkeys(n.strip() for n in names))}}}\n" if names else ""


def lint_text(top: str, filelist: Path, work: Path, goal: str = "lint_rtl", extra: str = "", waive: Path | None = None, blackbox=None) -> str:
    """The lint script (after `doc/vcst/examples/LINT/lint_rtl_goal`): no SDC; `goal`: the rule set (configure_lint_setup -goal)."""
    return LINT.format(top=top, work=work, filelist=filelist, goal=goal or "lint_rtl", blackbox=blackbox_lines(blackbox),
                       extra=(extra.rstrip() + "\n") if extra.strip() else "", waive=f"source {waive}\n" if waive else "", reports=REPORTS["lint"].format(work=work))


def text(role: str, top: str, root: Path, filelist: Path, work: Path, sdc: Path, sdcj: dict, extra: str = "", waive: Path | None = None,
         blackbox=None, resets: str | None = None, setup: str = "") -> str:
    """The script; `waive`: a file of waiver commands sourced after the check (the run of `<role>_check`); `blackbox`: modules made black boxes;
    `resets`: the `create_reset` lines of the setup step (None: from the SDC's resets); `setup`: the setup step's other commands (lib/setup.py)."""
    return SETUP.format(role=role, work=work, filelist=filelist, top=top, sdc=sdc, groups=group_lines(sdcj), blackbox=blackbox_lines(blackbox),
                        resets=resets if resets is not None else reset_lines(list(sdcj.get("resets") or [])), setup=setup, extra=(extra.rstrip() + "\n") if extra.strip() else "",
                        config=CONFIG.get(role, ""), waive=f"source {waive}\n" if waive else "", reports=REPORTS[role].format(work=work))


# -- GCA (pt_shell -constraints): the constraints on the synthesized netlist ------------------------------------------------------------------
# Its own text report cuts long lists, so the script writes every violation itself, in the format lib/vcstatic.py reads. A waiver is built from the
# violation's own objects (create_waiver takes collections, not names). Any error ends the run: pt_shell would wait at its prompt.
GCA = r"""# GCA run of {top} (Q3TUI): the SDC checked on the asic flow's netlist; netlist {sha}
proc q3_names {{x}} {{
  if {{![string match "_sel*" $x]}} {{ return $x }}
  set out {{}}
  foreach_in_collection o $x {{ lappend out [get_object_name $o] }}
  return [join $out " "]
}}
proc q3_params {{rule}} {{ return [join [get_attribute -quiet [get_rules $rule] parameters]] }}
proc q3_waive {{name rule message comment}} {{
  foreach_in_collection v [get_rule_violations -quiet -of_objects [get_rules $rule]] {{
    if {{[string trim [regsub -all {{\s+}} [get_attribute $v message] " "]] ne $message}} {{ continue }}
    set cmd [list create_waiver -name $name -rule $rule -comment $comment]
    foreach p [q3_params $rule] {{ lappend cmd -condition [list $p [get_violation_info -parameter $p $v]] }}
    eval $cmd
    return
  }}
}}
proc q3_report {{file}} {{
  set f [open $file w]
  foreach_in_collection r [get_rules *] {{
    set text ""
    set n 0
    foreach_in_collection v [get_rule_violations -quiet -of_objects $r] {{
      if {{[get_attribute $v is_waived] eq "true"}} {{ continue }}
      set rule [get_attribute $v rule]
      incr n
      append text "  Tag : $rule\n  Description : [string trim [regsub -all {{\s+}} [get_attribute $v message] " "]]\n  Violation : $rule:$n\n"
      foreach p [q3_params $rule] {{
        catch {{ append text "  $p : [regsub -all {{\s+}} [q3_names [get_violation_info -parameter $p $v]] " "]\n" }}
      }}
    }}
    if {{$n}} {{ puts $f "  $rule  ($n [get_attribute $r severity]s/0 waived)\n$text" }}
  }}
  close $f
}}
if {{[catch {{
  cd {work}
  set_app_var link_path [list "*" {libs}]
  set_app_var link_create_black_boxes false
  read_verilog {netlist}
  current_design {top}
  if {{![link_design]}} {{ error "the netlist does not link with its libraries" }}
  source {sdc}
{extra}  analyze_design
{waive}  q3_report {work}/gca_violations.rpt
}} q3_error]}} {{
  puts "Error: the GCA run stopped at: [string range [regsub -all {{\s+}} $errorInfo " "] 0 400]"
  exit 1
}}
exit
"""


def tcl_word(s: str) -> str:
    """`s` as one Tcl word, whatever is in it."""
    return '"' + re.sub(r'([\\"$\[\]{}])', r"\\\1", " ".join(s.split())) + '"'


def gca_text(top: str, netlist: Path, sha: str, libs: list[str], sdc: Path, work: Path, extra: str = "", waive: Path | None = None) -> str:
    return GCA.format(top=top, sha=sha[:12], work=work, libs=" ".join(tcl_word(x) for x in libs), netlist=netlist, sdc=sdc,
                      extra=(extra.rstrip() + "\n") if extra.strip() else "", waive=f"source {waive}\n" if waive else "")
