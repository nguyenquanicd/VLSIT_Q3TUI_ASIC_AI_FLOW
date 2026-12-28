"""Render explicit APB vectors. Never infer an oracle from RTL."""
from __future__ import annotations

import re
from pydantic import BaseModel, ConfigDict, Field

from q3tui.core.project import sha256_json
from . import plan


class Readback(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    address: int = Field(ge=0, le=0xffff)
    expected: int = Field(ge=0, le=0xffffffff)
    write: int | None = Field(None, ge=0, le=0xffffffff)


class Recipe(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    case_hash: str
    rows: dict[str, list[Readback]]
    witnesses: list[str]  # row for each failure mode, in plan order


def case_hash(case: dict) -> str:
    return sha256_json(plan.TbCase.model_validate(case).model_dump())


def render(case: dict, raw: dict) -> str:
    """Render only if the reviewed case and the complete vector table agree."""
    recipe = Recipe.model_validate(raw)
    c = plan.TbCase.model_validate(case)
    ids = [row.id for row in c.rows]
    if recipe.case_hash != case_hash(case):
        raise ValueError("stale recipe; refresh against the reviewed plan")
    if (c.random or c.with_groups or c.test_type != "directed" or not ids or len(set(ids)) != len(ids)
            or set(ids) != set(recipe.rows) or not all(recipe.rows.values())
            or not c.failure_modes or len(c.failure_modes) != len(recipe.witnesses)
            or not set(recipe.witnesses) <= set(ids)):
        raise ValueError("need a directed test with complete vectors and failure-mode witnesses")
    if not (re.fullmatch(r"TC-\d+", c.tc_id) and re.fullmatch(r"[a-z0-9_]+", c.name)
            and all(re.fullmatch(r"[\w.-]+", x, re.ASCII) for x in [*c.req_ids, *ids])):
        raise ValueError("invalid identifier")
    lines = [f"// {c.tc_id} | {', '.join(c.req_ids)}", f"task automatic {plan.task_name(case)}();",
             "  logic [31:0] observed;", "  reset_dut();"]
    for rid in ids:
        lines.append(f'  `TC_CASE("{rid}")')
        for i, witness in enumerate(recipe.witnesses, 1):
            if witness == rid:
                bug = " ".join(c.failure_modes[i - 1].split()).replace("`", "")
                lines.append(f"  // FM{i}: {bug} -> wrong readback instead of specified value")
        for v in recipe.rows[rid]:
            addr = f"16'h{v.address:04x}"
            if v.write is not None:
                lines.append(f"  apb_write({addr}, 32'h{v.write:08x});")
            lines.append(f"  apb_read({addr}, observed);")
            lines.append(f'  `TC_CHECK(observed === 32\'h{v.expected:08x}, "{rid} read {addr} expected {v.expected:08x}")')
    return "\n".join([*lines, "endtask", ""])
