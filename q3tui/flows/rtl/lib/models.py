"""The structured answers of the RTL flow's LLM stages (pydantic): in a module of their own (importable by name, so the steps, which are loaded
from their files, and the tests share the same classes)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from q3tui.steps.common import Question, QuestionOption


# -- rules -----------------------------------------------------------------------------------------------------------

class RuleFinding(BaseModel):
    severity: Literal["error", "warning"]
    ids: list[str] = Field(default_factory=list, description="the rule ids involved")
    problem: str
    suggestion: str = Field("", description="the exact change to make in config/rtl_rules.md")


class RulesResult(BaseModel):
    summary: str = ""
    findings: list[RuleFinding] = Field(default_factory=list)
    verible_flags: list[str] = Field(description="lint flags, one per line of the flags file (`--rules=…`)")
    format_flags: list[str] = Field(default_factory=list, description="formatter flags (`--indentation_spaces=2`), only what the rules state")
    mapping: list[str] = Field(default_factory=list, description="`RULE-ID: verible-rule` for every rule you enabled")
    not_checkable: list[str] = Field(default_factory=list, description="rule ids Verible cannot check")


# -- style_lint ------------------------------------------------------------------------------------------------------

class Fix(BaseModel):
    module: str = Field(description="the RTL module (file name without .sv)")
    request: str = Field(description="what to change, line by line, in the words of the rule; behaviour must stay the same")


class FlagProblem(BaseModel):
    rule: str = Field(description="the Verible rule (or flag) that is wrong")
    problem: str
    suggestion: str = Field("", description="what the flags should say instead")


class Waiver(BaseModel):
    module: str
    rule: str = Field(description="the Verible rule of the findings you accept")
    line_text: str = Field("", description="the source line (stripped); empty: every finding of this rule in the module")
    why: str = Field(description="the rule id and text that allow it")


class StyleVerdict(BaseModel):
    summary: str = ""
    fixes: list[Fix] = Field(default_factory=list)
    flag_problems: list[FlagProblem] = Field(default_factory=list)
    waived: list[Waiver] = Field(default_factory=list)
    questions: list[Question] = Field(default_factory=list, description="only the user can decide (a rule that cannot be met without changing behaviour)")


# -- smoke -----------------------------------------------------------------------------------------------------------

class Behaviour(BaseModel):
    id: str = Field(description="short id used in the SMOKE_RESULT line (S1, S2, …)")
    description: str
    req_ids: list[str] = Field(default_factory=list)


class SmokePlan(BaseModel):
    behaviours: list[Behaviour]
    summary: str = ""
    questions: list[Question] = Field(default_factory=list, description="only for what the spec leaves open (kind spec_gap)")


class Verdict(BaseModel):
    id: str = Field(description="the failing behaviour (or 'compile')")
    verdict: Literal["rtl_bug", "tb_bug", "prepare_bug", "spec_issue", "unsure"]
    module: str = Field("", description="rtl_bug: the RTL module to change; tb_bug: `top` when the fix belongs in the testbench's shared top "
                                         "(tb_top.sv: its monitors, checkers, helper tasks every test uses), else empty (the test's own file)")
    summary: str
    request: str = Field("", description="rtl_bug / tb_bug / prepare_bug: what to change, concretely")
    evidence: str = Field("", description="rtl_bug / tb_bug / prepare_bug: what a run showed (the debug dump's id when you have the debug tools, e.g. D2): the signals, "
                                          "the times and the values seen against the spec's, and the first point where they depart; a fix the user's "
                                          "answer to an earlier question asks for: `decided: <its id>` (SIM18)")
    decision: str = Field("", description="spec_issue / unsure: the open decision it waits for, the same short key for every failure that waits for it "
                                          "(an id the spec gives it, e.g. DEC-012, else a few words): they become one question")
    options: list[QuestionOption] = Field(default_factory=list, description=(
        "spec_issue / unsure: 2–4 ways to settle it, the one you recommend first. Each label is a complete decision worded as the answer itself "
        "(it is recorded as the user's decision and acted on: what changes, where), never \"the user must decide\" or a list of choices"))

    @model_validator(mode="after")
    def _hand_over_says_what(self) -> "Verdict":
        # (a fix is handed over only with what to change: rv32iv: three tb_bug verdicts with evidence and no request became questions with no
        # options — "keep the spec, the failing side is the bug" — for fixes nobody had to decide)
        if self.verdict in ("rtl_bug", "tb_bug", "prepare_bug") and not self.request.strip():
            raise ValueError(f"{self.id}: a {self.verdict} needs `request`: what to change, concretely (or answer spec_issue / unsure with options)")
        return self

    def question(self, what: str, ids: list[str] | None = None) -> Question:
        """The question for the user (`what`: "Test" / "Smoke test"; `ids`: every failure that waits for the same decision): the options as its pick
        list, the first one as the default."""
        ids = ids or [self.id]
        head = f"{what}{'s' if len(ids) > 1 else ''} {', '.join(ids)}" + (f" ({self.decision})" if self.decision and len(ids) > 1 else "")
        opts = self.options[:4]
        return Question(id="", question=f"{head}: {self.summary}", blocking=True, kind="spec_gap" if self.verdict == "spec_issue" else "design_choice",
                        default_assumption=opts[0].label if opts else (self.request or "Keep the spec as written and treat the failing side as the bug."),
                        options=opts)


class SmokeTriage(BaseModel):
    verdicts: list[Verdict]


# -- csr (the APB-CSR-Generator's register map) ----------------------------------------------------------------------

def _num(v):
    """An int, or a string like `0x10` / `16'h10` / `8` (what a spec or a model writes)."""
    if isinstance(v, str):
        t = v.strip().lower().replace("_", "")
        if "'h" in t:
            t = "0x" + t.split("'h", 1)[1]
        elif "'d" in t:
            t = t.split("'d", 1)[1]
        elif "'b" in t:
            return int(t.split("'b", 1)[1], 2)
        return int(t, 0)
    return v


class CsrField(BaseModel):
    name: str = Field(description="field name (identifier); `reserved` for bits that do nothing")
    msb: int
    lsb: int
    type: Literal["rw", "ro", "rwi", "w1c"] = Field(description=(
        "rw: software read/write. ro: read-only, driven by hardware through a port (`reserved` reads 0). rwi: software read/write, hardware may "
        "also write (the hardware write wins a same-cycle write, generator 3.7). w1c: software writes 1 to clear, hardware may set (hardware wins)"))
    reset: int = 0
    description: str = ""

    _n = field_validator("msb", "lsb", "reset", mode="before")(_num)


class CsrRegister(BaseModel):
    name: str = Field(description="register name (identifier, lowercase)")
    offset: int = Field(description="byte offset, a multiple of 4")
    description: str = ""
    fields: list[CsrField]

    _n = field_validator("offset", mode="before")(_num)


class CsrMap(BaseModel):
    has_registers: bool = Field(True, description="false when the spec has no software-visible register map (nothing to generate)")
    module_name: str = Field("", description="name of the generated CSR module: the one the module map gives the register block, else <top>_csr")
    parent: str = Field("", description="the module that instantiates it (empty: the top)")
    addr_width: int = 16
    data_width: int = 32
    asynchronous: bool = Field(False, description="the registers live on a clock of their own, asynchronous to the APB clock")
    registers: list[CsrRegister] = Field(default_factory=list)
    req_ids: list[str] = Field(default_factory=list, description="the requirement ids the register map implements")
    summary: str = ""
    questions: list[Question] = Field(default_factory=list, description="only for what the spec leaves open about the registers")


# -- dv flow: the test programs of the `prepare` step ------------------------------------------------------------------

class TestInputs(BaseModel):
    tc_id: str = Field(description="the test case (TC-004)")
    files: list[str] = Field(default_factory=list, description="the files this test reads, relative to prog_dir, that `make` builds (lists, images, references)")
    external: list[str] = Field(default_factory=list, description="files it reads that only the user can provide (a trained model's export, a firmware "
                                                                    "image from elsewhere), relative to prog_dir")
    plusargs: list[str] = Field(default_factory=list, description=(
        "the plusargs this test's simulation run must get, as the testbench reads them ($value$plusargs): +NAME=value, a file as its path relative "
        "to prog_dir (+IMEM_HEX=imem.hex); code passes them on the run of this test (files as absolute paths)"))
    plusargs_file: str = Field("", description=(
        "a file the build writes in prog_dir holding more plusargs of the run (values only the build knows: an address from the link map), one "
        "line; code reads it when the test runs"))
    note: str = ""


class ToolNeed(BaseModel):
    name: str = Field(description="a program the build of src/sw runs, as its command name (a cross compiler, a reference simulator, a model or "
                                  "script interpreter: arm-none-eabi-gcc, spike, octave, python3) — not make, nor the shell basics (sh, cp, mkdir, "
                                  "sed, awk, cat)")
    var: str = Field("", description="the Makefile variable that holds it, when there is one (CC, SPIKE): code sets it to the path it finds")
    purpose: str = Field("", description="what the build uses it for, in one short sentence")


class InstallStep(BaseModel):
    what: str = Field(description="what the step does, a few words (download the release, unpack, configure, build, install)")
    cmd: str = Field(description=(
        "one bash command line, run in the tool's own folder (its install prefix, $PREFIX): curl -fL, tar, git clone --depth 1, ./configure "
        "--prefix=\"$PREFIX\", make -j\"$JOBS\", make install — never sudo, a system package manager (apt, yum, dnf, brew, pip install outside "
        "$PREFIX), nor a path outside $PREFIX"))


class ToolInstall(BaseModel):
    name: str = Field(description="the program, as the build calls it (the name you were given)")
    steps: list[InstallStep] = Field(default_factory=list, description=(
        "the commands that put it into $PREFIX: an official prebuilt release for this platform when there is one (download + unpack), else "
        "its source built with --prefix=\"$PREFIX\" (empty: it cannot be installed this way — say why in `note`)"))
    binary: str = Field("", description="where the program is after the steps, relative to $PREFIX (bin/spike, bin/riscv-none-elf-gcc)")
    after: list[str] = Field(default_factory=list, description="other missing tools of this list that must be installed first (a build that needs them)")
    note: str = Field("", description="anything the user should know (the version chosen, a name that differs from the one asked for)")


class InstallPlan(BaseModel):
    tools: list[ToolInstall] = Field(default_factory=list, description="one entry per tool asked about")


class PrepareResult(BaseModel):
    summary: str = ""
    prog_dir: str = Field(description="the folder the testbench reads the programs from, relative to the project (as the testbench's default), "
                                      "e.g. build/tb/programs")
    tests: list[TestInputs] = Field(default_factory=list, description="every test case that reads input files, with what it reads")
    tools: list[ToolNeed] = Field(default_factory=list, description="every program your Makefile and scripts run (always the whole list): code checks "
                                                                    "each is installed and asks the user where the missing ones are")
    questions: list[Question] = Field(default_factory=list)
