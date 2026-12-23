"""Functional coverage of the plain testbench (flows/dv/plain/coverage.py): the model → SystemVerilog, the logs → merged bins, the holes."""

from __future__ import annotations

import os
import shutil
import subprocess

import pytest

from q3tui.flows.dv.plain import coverage as c


def group() -> c.CovGroup:
    return c.CovGroup(name="wr", sample_at="each accepted write", req_ids=["REQ-001"], points=[
        c.CovPoint(name="cp_len", what="burst length", width=4, bins=[c.CovBin(name="one", values="0"), c.CovBin(name="mid", values="[1:14]"),
                                                                       c.CovBin(name="max", values="15")]),
        c.CovPoint(name="cp_kind", what="kind", width=2, bins=[c.CovBin(name="k", values="[0:2]", kind="array"),
                                                                c.CovBin(name="rsv", values="3", kind="ignore")])],
        crosses=[c.CovCross(name="x_len_kind", points=["cp_len", "cp_kind"], ignore=[["max", "k_2"]])])


def test_value_sets_are_read_like_sv_and_a_set_that_is_not_plain_numbers_is_none():
    assert c.values("0, [2:4], 'h10") == [0, 2, 3, 4, 16]
    assert c.values("[14:$]", width=4) == [14, 15]
    assert c.values("[-2:1]", width=4, signed=True) == [-2, -1, 0, 1]
    assert c.values("[0:$]", width=32) is None  # (more than ARRAY_MAX)
    assert c.values("MODE_A") is None


def test_the_bins_that_count_follow_ieee_ignore_array_and_cross_rules():
    g = group()
    assert c.point_bins(g.points[0]) == ["one", "mid", "max"]
    assert c.point_bins(g.points[1]) == ["k_0", "k_1", "k_2"]  # (an array bin: one per value; the ignored value is no bin)
    assert c.cross_bins(g, g.crosses[0]) == ["one,k_0", "one,k_1", "one,k_2", "mid,k_0", "mid,k_1", "mid,k_2", "max,k_0", "max,k_1"]
    p = c.CovPoint(name="cp_a", what="a", width=2, bins=[c.CovBin(name="lo", values="[0:1]"), c.CovBin(name="no", values="1", kind="ignore")])
    assert c.point_bins(p) == ["lo"]


def test_an_excluded_bin_named_without_its_group_still_leaves_the_count():
    """rv32iv: the planner returned `cp_pready_wait two` (no group); "leave them out" stored it as is and the merge, which matches
    `<group>.<item> <bin>`, kept counting it."""
    rd = c.CovGroup(name="rd", sample_at="each read", points=[c.CovPoint(name="cp_lat", what="latency", width=2,
                                                                          bins=[c.CovBin(name="a", values="0"), c.CovBin(name="b", values="1")])])
    groups = [group(), rd]
    assert c.qualify(["cp_len mid", "wr.cp_len max", "x_len_kind  one,k_0"], groups) == ["wr.cp_len mid", "wr.cp_len max", "wr.x_len_kind one,k_0"]
    assert c.qualify(["cp_lat b"], groups, "wr") == ["rd.cp_lat b"]           # (the group that has the point wins over the one given)
    assert c.qualify(["cp_nope x"], groups, "wr") == ["wr.cp_nope x"] and c.qualify(["cp_nope x"], groups) == ["cp_nope x"]
    hits = {"t": {"sim": {}, "bins": {"wr.cp_len": {"one": 1, "max": 1}}}}
    assert c.merge([group()], hits, 100.0, set(c.qualify(["cp_len mid"], groups)))["groups"][0]["items"][0]["holes"] == []


def test_code_finds_what_would_not_compile_or_could_never_be_hit():
    assert c.problems([group()]) == []
    bad = c.CovGroup(name="bad", sample_at="x", points=[
        c.CovPoint(name="cp_a", what="a", width=2, bins=[c.CovBin(name="b", values="[5:6]"), c.CovBin(name="b", values="1")]),
        c.CovPoint(name="cp_b", what="b", width=8, bins=[c.CovBin(name="all", values="[0:$]", kind="array"), c.CovBin(name="d", kind="default")])],
        crosses=[c.CovCross(name="x", points=["cp_a", "cp_z"]), c.CovCross(name="y", points=["cp_a", "cp_b"], ignore=[["b"]])])
    probs = "\n".join(c.problems([bad, bad]))
    for want in ("two coverage groups have this name", "bin b twice", "outside what 2 bit(s) hold", "cp_z unknown", "names 1 bin(s) for 2 point(s)"):
        assert want in probs
    assert "array bin" not in probs  # (256 values: an array bin may hold them)


def test_a_name_that_is_an_sv_keyword_is_renamed_everywhere_it_is_used():
    """rv32iv: `bins byte = {0};` did not compile."""
    g = c.CovGroup(name="g", sample_at="x", points=[
        c.CovPoint(name="int", what="a", width=2, bins=[c.CovBin(name="byte", values="0"), c.CovBin(name="b", values="1")]),
        c.CovPoint(name="cp_b", what="b", width=1, bins=[c.CovBin(name="z", values="0")])],
        crosses=[c.CovCross(name="cross", points=["int", "cp_b"], ignore=[["byte", "*"]])])
    assert [p.name for p in g.points] == ["int_", "cp_b"] and g.points[0].bins[0].name == "byte_" and g.crosses[0].name == "cross_"
    assert c.problems([g]) == [] and c.cross_bins(g, g.crosses[0]) == ["b,z"]
    sv = c.render([g])
    assert "bins byte_ = {0};" in sv and "int_: coverpoint" in sv and "cross_: cross int_, cp_b" in sv and "binsof(int_.byte_)" in sv


def test_the_generated_sv_has_a_native_covergroup_and_logs_the_same_bins():
    sv = c.render([group()])
    for want in ("class cov_wr;", "covergroup cg with function sample(bit [3:0] v_cp_len, bit [1:0] v_cp_kind);", "bins k[] = {[0:2]};",
                 "ignore_bins rsv = {3};", "x_len_kind: cross cp_len, cp_kind", "binsof(cp_len.max) && binsof(cp_kind) intersect {2}",
                 'if (v_cp_len inside {[1:14]}) tc_cov_b_cp_len.push_back("mid");', "cov_wr cov_wr_h = new();", "function automatic void tc_cov_report"):
        assert want in sv, want
    assert "class cov_" not in c.render([]) and "function automatic void tc_cov_report" in c.render([])  # (no model: compiles the same)
    assert "cov_wr_h.sample(cp_len /* burst length; 4 bits */, cp_kind /* kind; 2 bits */)" in c.api([group()])


def test_the_sample_calls_are_required_and_tb_common_comes_before_the_components(tmp_path):
    (tmp_path / "env").mkdir()
    top = '`include "tb_common.svh"\n`include "env/mon.svh"\n'
    assert "the group wr is never sampled" in c.sample_problems(top, tmp_path, [group()])[0]
    (tmp_path / "env" / "mon.svh").write_text("// cov_wr_h.sample(a, b) in a comment does not count\ntask t; cov_wr_h . sample(a, b); endtask\n")
    assert c.sample_problems(top, tmp_path, [group()]) == []
    assert "must come before" in c.sample_problems('`include "env/mon.svh"\n`include "tb_common.svh"\n', tmp_path, [group()])[0]


def test_bins_the_literals_of_the_sample_calls_rule_out_are_found(tmp_path):
    (tmp_path / "env").mkdir()
    mon = tmp_path / "env" / "mon.svh"

    def lost(text: str) -> dict:
        mon.write_text(text)
        return c.constant_samples(tmp_path, [group()]).get("wr", {})

    assert lost("task t; cov_wr_h.sample(4'(len[f(a, b)]), 2'(k)); endtask") == {}
    one = lost("task t; cov_wr_h.sample(4'(n > 15 ? 15 : n), 2'd1); endtask")
    assert one == {"cp_kind": {"k_0", "k_2"}, "x_len_kind": {"one,k_0", "one,k_2", "mid,k_0", "mid,k_2", "max,k_0"}}
    assert lost("task t; cov_wr_h.sample(4'(4'd0), k); cov_wr_h . sample('hF, k); endtask") == {                             # (two literals: two bins)
        "cp_len": {"mid"}, "x_len_kind": {"mid,k_0", "mid,k_1", "mid,k_2"}}
    assert lost("task t; cov_wr_h.sample(0, k); if (x) cov_wr_h.sample(len, k); endtask") == {}                           # (one call can vary)
    # rv32iv: each point varies in one call and is a literal in the other: every point's bin can be hit, most of the cross's cannot
    assert lost("task t; cov_wr_h.sample(len, 2'd3); cov_wr_h.sample(4'd0, k); endtask") == {
        "x_len_kind": {"mid,k_0", "mid,k_1", "mid,k_2", "max,k_0", "max,k_1"}}
    assert lost("// cov_wr_h.sample(0, 0);\n") == {} and lost("task t; cov_wr_h.sample(0); endtask") == {}                # (not sampled / not understood)
    s = c.merge([group()], {"t": {"sim": {}, "bins": {"wr.cp_len": {"one": 1}, "wr.cp_kind": {"k_1": 1}, "wr.x_len_kind": {"one,k_1": 1}}}})["groups"][0]
    rest, mine = c.split_holes(s, one)
    assert mine == {"cp_kind": ["k_0", "k_2"], "x_len_kind": ["one,k_0", "one,k_2", "mid,k_0", "mid,k_2", "max,k_0"]}
    assert {i["name"]: i["holes"] for i in rest["items"]} == {"cp_len": ["mid", "max"], "cp_kind": [], "x_len_kind": ["mid,k_1", "max,k_1"]}


def test_the_logs_are_merged_over_every_test_and_checked_against_the_simulator():
    g = group()
    a = c.parse("TC_COV TC-1 wr 26.3889\nTC_COVBIN TC-1 wr.cp_len one 2\nTC_COVBIN TC-1 wr.cp_kind k_0 2\nTC_COVBIN TC-1 wr.x_len_kind one,k_0 2\n", "TC-1")
    b = c.parse("TC_COV TC-2 wr 50.0\nTC_COVBIN TC-2 wr.cp_len max 1\nTC_COVBIN TC-2 wr.cp_kind k_1 1\nTC_COVBIN TC-2 wr.x_len_kind max,k_1 1\n", "TC-2")
    assert c.parse("TC_RESULT TC-3 PASS\n", "TC-3") is None and c.parse("TC_COVBIN TC-9 wr.cp_len one 1\n", "TC-1") is None
    m = c.merge([g], {"TC-1": a, "TC-2": b})
    w = m["groups"][0]
    assert [(i["name"], i["hit"], i["bins"]) for i in w["items"]] == [("cp_len", 2, 3), ("cp_kind", 2, 3), ("x_len_kind", 2, 8)]
    assert w["tests"] == ["TC-1", "TC-2"] and m["below"] == ["wr"]
    assert m["mismatches"] == ["TC-2 wr: the bin log gives 26.39%, the simulator 50.00%"]  # (TC-1 agrees; TC-2's simulator number is made up)
    assert c.merge([g], {"TC-1": a, "TC-2": b}, excluded={"wr.cp_len mid", "wr.cp_kind k_2"})["groups"][0]["items"][0]["pct"] == 100.0
    text = c.holes_text(w, g)
    assert "cp_len (2/3 hit): mid = {[1:14]}" in text and "cp_kind (2/3 hit): k_2 = {2}" in text and "x_len_kind (2/8 hit)" in text
    never = c.merge([g], {"TC-1": {"sim": {}, "bins": {}}})["groups"][0]
    assert not never["sampled"] and never["pct"] == 0.0


SIMS = {"vcs": ["vcs", "-full64", "-sverilog", "-q", "-R", "-l", "sim.log"], "xrun": ["xrun", "-q", "-sv", "-l", "sim.log"],
        "vsim": None}


@pytest.mark.skipif(not (shutil.which("vcs") or shutil.which("xrun")), reason="no simulator with covergroups (vcs / xrun) on PATH")
def test_the_simulator_and_the_bin_log_agree_on_a_real_simulator(tmp_path):
    """The point of the bin log: code's per-test percentage equals the simulator's `get_inst_coverage()` (ignore, array, cross ignore)."""
    g = group()
    (tmp_path / c.FILE).write_text(c.render([g]))
    (tmp_path / "t.sv").write_text(f'''module t;
  `include "{c.FILE}"
  initial begin
    cov_wr_h.sample(0, 0); cov_wr_h.sample(0, 3); cov_wr_h.sample(15, 2); cov_wr_h.sample(7, 1); cov_wr_h.sample(15, 1);
    tc_cov_report("TC-1");
    $finish;
  end
endmodule
''')
    tool = "vcs" if shutil.which("vcs") else "xrun"
    subprocess.run([*SIMS[tool], "t.sv"], cwd=tmp_path, capture_output=True, timeout=600, env=os.environ)
    log = (tmp_path / "sim.log").read_text(errors="replace")
    got = c.parse(log, "TC-1")
    assert got and got["sim"], log[-2000:]
    assert c.mismatches([g], {"TC-1": got}) == []
    x = c.merge([g], {"TC-1": got})["groups"][0]["items"][2]  # (15,2 is an ignored tuple — logged, never counted; 0,3 an ignored value)
    assert x["hit"] == 3 and set(x["counts"]) >= {"one,k_0", "max,k_1", "mid,k_1"} and "max,k_2" not in x["holes"]
