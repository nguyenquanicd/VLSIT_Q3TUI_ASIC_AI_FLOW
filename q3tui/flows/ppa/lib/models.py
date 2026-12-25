"""What the LLM stages of the PPA flow return."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

Metric = Literal["fmax_mhz", "wns_ns", "area_um2", "power_uw", "dynamic_uw", "leakage_uw", "other"]


class Requirement(BaseModel):
    id: str = Field(description="The requirement's own id in the spec (PPA-001, REQ-012 …); empty when it has none")
    text: str = Field(description="What it asks, in one short sentence")
    metric: Metric = Field(description="What it limits. power_uw: total power. other: anything the synthesis reports do not give (latency, throughput, gate count …)")
    op: Literal[">=", "<="] = ">="
    limit: float | None = Field(None, description="The number as written; null for `other` or when no number is given")
    unit: str = Field("", description="The unit as written (MHz, ns, um2, mW …)")
    hard: bool = Field(description="true: a requirement that must be met; false: a goal or an estimate")
    document: str = Field(description="The spec file")
    quote: str = Field(description="The exact words of the spec it comes from (copied, one line or table row)")


class Requirements(BaseModel):
    requirements: list[Requirement] = Field(default_factory=list, description="Empty when the spec states none: never invent one")


class Finding(BaseModel):
    metric: Literal["performance", "power", "area"]
    module: str
    file: str = Field(description="src/rtl/<file>")
    line: int
    issue: str = Field(description="What in this code costs the metric, in one or two sentences")
    evidence: str = Field(description="The report number or the code that shows it")


class Analysis(BaseModel):
    summary: str = Field(description="How the RTL works where it matters for PPA, and where the metric is lost (3-6 sentences)")
    findings: list[Finding] = Field(default_factory=list, description="Most important first; at most 8")


class Effect(BaseModel):
    metric: Literal["fmax_mhz", "power_uw", "area_um2"]
    low_pct: float = Field(description="Change of the metric itself in %, the lower end (area -5 = 5% smaller; fmax 10 = 10% faster)")
    high_pct: float = Field(description="The higher end of the change in %")


class Proposal(BaseModel):
    title: str = Field(description="What is done, in at most 8 words")
    methods: list[str] = Field(description="Method ids of the knowledge index it applies (usually one)")
    target: Literal["rtl", "spec", "sdc", "tool"] = Field(description="Who makes it: rtl (I/O identical in every cycle), spec (latency, throughput, "
                                                         "interface or power intent changes: decided in the spec first), sdc (a constraint), tool (a compile option)")
    module: str = Field("", description="target rtl: the module to change (file name without extension)")
    changes_registers: bool = Field(False, description="target rtl: true when a flip-flop is added, removed, re-encoded or loaded differently (a new flag counts)")
    change: str = Field(description="What to change, concretely, in one to four sentences")
    why: str = Field(description="The finding it answers, with its file:line")
    before_code: str = Field("", description="The lines of today, shortened (at most 12)")
    after_code: str = Field("", description="The same lines after the change (at most 16)")
    effects: list[Effect] = Field(description="The predicted change of each metric, as an honest range; a metric that does not change is left out")
    risk: str = Field("", description="What could go wrong, or the assumption it needs")
    differs: str = Field("", description="Only when the same method on the same module was reverted in an earlier round: what exactly failed then, and what is different now so that it does not again")
    sdc_lines: str = Field("", description="target sdc: the SDC commands, one per line")
    tool_flag: Literal["", "-gate_clock", "-retime"] = Field("", description="target tool: the compile_ultra option")


class Suggestions(BaseModel):
    summary: str = Field(description="The direction, in 2-4 sentences: what is worth doing and why")
    lessons: list[str] = Field(default_factory=list, description="One per earlier round whose result was worse or reverted: why the prediction failed, what is done differently now")
    proposals: list[Proposal] = Field(description="Best first, at most 5, each one independent of the others where possible. Empty when nothing helps")
    recommended: list[int] = Field(default_factory=list, description="Positions (1 = first) of the proposals to apply together in this round")
    no_proposal_reason: str = Field("", description="Why there is none, when `proposals` is empty")
