"""The answers of the spec_v2 flow's review stages (importable: a step.py is loaded from its file)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class Finding(BaseModel):
    severity: Literal["blocker", "major", "minor"] = Field(description=(
        "blocker: the RTL would hang, lose data or break a protocol, or two documents contradict each other on a contract; "
        "major: a wrong number / budget, a missing case, an unbounded wait, an inconsistency inside the document; minor: wording, a missing detail"))
    doc: str = Field("", description='the document to fix: "has", "hdd:<ip>" or "csr:<ip>" (empty: the document under review)')
    section: str = Field(description="section number and title, e.g. '3.2 <sub-module>'")
    problem: str = Field(description="what is wrong, with the short evidence (quote the numbers / names)")
    fix: str = Field("", description="the concrete change to make")


class Review(BaseModel):
    findings: list[Finding] = Field(default_factory=list, description="most severe first; empty when nothing is wrong")
    summary: str = ""
