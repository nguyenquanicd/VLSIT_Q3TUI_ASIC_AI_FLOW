"""What a test-case writer is given by code (flows/dv/plain/context.py) and the hook's limits on fetching it again (llm/runtime.py)."""

from __future__ import annotations

from pathlib import Path

import anyio

from q3tui.flows.dv.plain import context
from q3tui.llm.runtime import Stage, _path_guard

SPEC = """# Block spec

## 3. Requirements
| ID | Requirement |
|---|---|
| REQ-FUNC-001 | The block adds. |
| REQ-FUNC-002 | The block subtracts. |

## 6. Interfaces
### 6.2 Command port
cmd_valid starts a command; cmd_ready is high in IDLE.
### 6.3 Memory port
mem_req is held until mem_ack.

## 10. Control
### 10.1 FSM
| Code | State |
|---|---|
| ASM-028 | IDLE=0, RUN=1 |
The FSM goes IDLE → RUN → IDLE.
"""

TOP = """module tb_top;
  // send one command
  task automatic send_cmd(input logic [7:0] op);
    cmd_valid = 1; cmd = op;
    @(posedge clk); cmd_valid = 0;
  endtask
  task automatic wait_idle();
    while (!cmd_ready) @(posedge clk);
  endtask
  function automatic int unused_helper();
    return 0;
  endfunction
endmodule
"""


def _files(tmp_path: Path) -> tuple[Path, Path]:
    spec = tmp_path / "spec.md"
    spec.write_text(SPEC)
    top = tmp_path / "tb_top.sv"
    top.write_text(TOP)
    return spec, top


def test_a_writer_is_given_the_sections_its_tests_come_from_and_the_lines_that_define_their_ids(tmp_path):
    spec, top = _files(tmp_path)
    req_meta = {"REQ-001": {"source_section": "§3 REQ-FUNC-001; §6.2"}, "REQ-002": {"source_section": "§10.1 Table 10-2"}}
    cases = [{"tc_id": "TC-001", "req_ids": ["REQ-001"], "description": "issue a command, see the state of ASM-028"},
             {"tc_id": "TC-002", "req_ids": ["REQ-002"], "observe": "mem_req per section 6.3"}]
    b = context.build(cases=cases, req_meta=req_meta, spec_files=[(spec, "spec.md")], top=None, example=None)
    assert b.sections == ["6.2", "10.1", "6.3"]  # (§3 named with an id: that id's row, not the whole table; "Table 10-2" is no section)
    assert "cmd_ready is high in IDLE" in b.text and "mem_req is held" in b.text and "IDLE → RUN" in b.text
    assert "| REQ-FUNC-001 | The block adds. |" in b.text and "| ID | Requirement |" in b.text  # (the row, with its table's header)
    assert "REQ-FUNC-002" not in b.text and "Block spec" not in b.text
    lines = SPEC.splitlines()
    got = {label: (a, z) for a, z, label in b.lines[spec]}
    a, z = got["the prompt: §6.2"]
    assert lines[a - 1] == "### 6.2 Command port" and z == a + 1


def test_the_task_bodies_the_tests_use_most_are_given_once_to_every_writer(tmp_path):
    spec, top = _files(tmp_path)
    tests = []
    for k in range(3):
        t = tmp_path / f"tc_00{k}_x.sv"
        t.write_text("task automatic tc();\n  send_cmd(8'h1);\n" + ("  wait_idle();\n" if k else "") + "endtask\n")
        tests.append(t)
    common = context.common((top, "tb_top.sv"), tests)
    assert common.sections == ["send_cmd", "wait_idle"] and "cmd_valid = 1" in common.text and "unused_helper" not in common.text
    b = context.build(cases=[{"tc_id": "TC-009", "req_ids": [], "description": "uses unused_helper and send_cmd"}], req_meta={},
                      spec_files=[], top=(top, "tb_top.sv"), example=None, skip=set(common.sections))
    assert b.sections == ["unused_helper"] and "send_cmd" not in b.text  # (a body the common part gave is not given again)


def _guard(stage: Stage):
    hook = _path_guard(stage, None)

    def call(tool: str, **inp) -> str | None:
        out = anyio.run(hook, {"tool_name": tool, "tool_input": inp}, "id", None)
        return (out.get("hookSpecificOutput") or {}).get("permissionDecisionReason") if out else None

    return call


def test_a_read_of_lines_the_stage_has_already_is_refused_saying_where_they_are(tmp_path):
    spec, top = _files(tmp_path)
    stage = Stage(name="tb_g1", system_prompt="", prompt="", cwd=tmp_path, context_lines={spec: [(8, 9, "the prompt: §6.2")]})
    call = _guard(stage)
    assert "the prompt: §6.2" in call("Read", file_path=str(spec), offset=8, limit=2)
    assert call("Read", file_path=str(spec), offset=12, limit=3) is None  # (new lines: read, and remembered)
    assert "a Read" in call("Read", file_path=str(spec), offset=12, limit=3)
    assert call("Read", file_path=str(spec), offset=1, limit=40) is None  # (mostly new)


def test_a_writers_lookups_and_edits_have_a_soft_limit_and_writing_never_does(tmp_path):
    spec, top = _files(tmp_path)
    out = tmp_path / "tc_001_x.sv"
    stage = Stage(name="tb_g1", system_prompt="", prompt="", cwd=tmp_path, context_lines={}, read_budget=2, edit_budget=1, write_files=[out])
    call = _guard(stage)
    assert call("Grep", pattern="IDLE", path=str(spec)) is None and call("Read", file_path=str(top)) is None
    assert "write the files now" in call("Grep", pattern="RUN", path=str(spec))
    assert call("Write", file_path=str(out), content="x") is None
    assert call("Edit", file_path=str(out), old_string="x", new_string="y") is None
    assert "ONE Write" in call("Edit", file_path=str(out), old_string="y", new_string="z")
    assert call("Write", file_path=str(out), content="z") is None


def test_the_edits_of_one_response_count_once_for_the_edit_limit(tmp_path, monkeypatch):
    """rv32iv: a test update sent ten Edits of one file in ONE response (one turn); the limit counted the calls, refused seven, and the file
    was written whole again. The limit is on the responses that edit a file: another round after the limit is what re-sends the
    conversation."""
    from q3tui.llm import runtime

    out = tmp_path / "tc_001_x.sv"
    stage = Stage(name="tb_upd_g1", system_prompt="", prompt="", cwd=tmp_path, context_lines={}, edit_budget=1, write_files=[out])
    hook = _path_guard(stage, None)
    monkeypatch.setattr(runtime, "_RESPONSE", {"t1": "msg_A", "t2": "msg_A", "t3": "msg_A", "t4": "msg_B"})

    def call(tool_id: str) -> str | None:
        out_ = anyio.run(hook, {"tool_name": "Edit", "tool_input": {"file_path": str(out), "old_string": "x", "new_string": "y"}}, tool_id, None)
        return (out_.get("hookSpecificOutput") or {}).get("permissionDecisionReason") if out_ else None

    assert call("t1") is None and call("t2") is None and call("t3") is None  # (one response: one round)
    assert "ONE Write" in call("t4") and "one round" in call("t4")           # (the next response's Edit is a second round)
    assert call("t3") is None
