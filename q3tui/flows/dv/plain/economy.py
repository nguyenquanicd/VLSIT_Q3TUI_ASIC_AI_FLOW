"""Compact wire format for *new* groups; on disk the normal DV schema is unchanged."""
from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

from .plan import ROW_KINDS, TbCase, TbGroupPlan, TbRow


class ShortRow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    i: str = Field("", description="Only for an explicit row ID; otherwise numbered by code")
    f: str = Field(min_length=1, description="Exact inventory function")
    k: str = Field(json_schema_extra={"enum": list(ROW_KINDS)}, description="Scenario kind")
    s: str = Field(min_length=1, description="Stimulus")
    e: str = Field(min_length=1, description="Expected observation from the spec")
    q: str = Field("", description="Exact supporting spec quotation, when available")


class ShortCase(TbCase):
    rows: list[ShortRow] = Field(default_factory=list)


class ShortPlan(TbGroupPlan):
    test_cases: list[ShortCase] = Field(default_factory=list)

    def expand(self, group: str) -> TbGroupPlan:
        cases = []
        for tc in self.test_cases:
            rows = [TbRow(id=r.i, function=r.f, kind=r.k, stimulus=r.s, expect=r.e, spec_quote=r.q) for r in tc.rows]
            # normalize() assigns IDs and derives the function inventory from the rows.
            cases.append(TbCase(**tc.model_dump(exclude={"rows", "group"}), group=group, rows=rows))
        return TbGroupPlan(**self.model_dump(exclude={"test_cases"}), test_cases=cases)


COMPACT = """
For this new group use the compact row schema: f=function, k=kind, s=stimulus,
e=expected observable result, q=verbatim source excerpt (omit if unavailable).
Copy f exactly from the inventory, including prefixes, and link its REQ in req_ids.
Keep each stimulus and result precise
and concise. Preserve every scenario, failure mode, oracle and requirement link.
Omit empty/default fields, generated IDs and the group name. Keep the functions
list whenever it includes anything beyond the directed rows. Keep any explicit
row ID as i. Group compatible rows sharing the same setup into a single test.
"""
