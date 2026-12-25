"""The numbers of the PPA flow, all code: what is measured, a target against a measurement, two measurements against each other, a prediction.

A measurement is a small dict made from `schemas/asic_synth.json` (`measured`). Predictions are ranges, never single numbers."""
from __future__ import annotations

# metric -> (title, unit, better: +1 higher / -1 lower, axis)
METRICS = {
    "fmax_mhz": ("Fmax", "MHz", 1, "performance"),
    "wns_ns": ("Worst slack", "ns", 1, "performance"),
    "area_um2": ("Area", "µm²", -1, "area"),
    "power_uw": ("Power", "µW", -1, "power"),
    "dynamic_uw": ("Dynamic power", "µW", -1, "power"),
    "leakage_uw": ("Leakage power", "µW", -1, "power"),
}
MAIN = ("fmax_mhz", "power_uw", "area_um2")  # one per axis: what is compared and predicted
AXIS_OF = {"fmax_mhz": "performance", "power_uw": "power", "area_um2": "area"}
UNITS = {  # unit as written -> (canonical unit, factor)
    "mhz": ("MHz", 1), "ghz": ("MHz", 1000), "khz": ("MHz", 1e-3), "ns": ("ns", 1), "ps": ("ns", 1e-3), "um2": ("µm²", 1), "µm2": ("µm²", 1), "μm2": ("µm²", 1),
    "um^2": ("µm²", 1), "µm²": ("µm²", 1), "μm²": ("µm²", 1), "um²": ("µm²", 1), "mm2": ("µm²", 1e6), "mm²": ("µm²", 1e6), "mm^2": ("µm²", 1e6),
    "nw": ("µW", 1e-3), "uw": ("µW", 1), "µw": ("µW", 1), "μw": ("µW", 1), "mw": ("µW", 1000), "w": ("µW", 1e6)}
NOISE_PCT = 0.5  # a smaller change is no change


def canonical(metric: str, value: float, unit: str) -> float | None:
    """`value` in the metric's own unit; None when the unit does not fit the metric."""
    want = METRICS[metric][1]
    got, factor = UNITS.get((unit or want).strip().lower(), (None, 0))
    return round(value * factor, 6) if got == want else None


def measured(synth: dict) -> dict:
    """The measurement of one synthesis run (schemas/asic_synth.json)."""
    t, p, a = synth.get("timing") or {}, synth.get("power") or {}, synth.get("area") or {}
    return {"fmax_mhz": t.get("fmax_mhz"), "wns_ns": t.get("slack_ns", t.get("wns_ns")), "area_um2": a.get("total_um2"), "power_uw": p.get("total_uw"),
            "dynamic_uw": p.get("dynamic_uw"), "leakage_uw": p.get("leakage_uw"), "cells": a.get("cells"), "logic_levels": t.get("logic_levels"),
            "startpoint": t.get("startpoint"), "endpoint": t.get("endpoint"), "rtl_sha": synth.get("rtl_sha"), "library": synth.get("library"),
            "clocks": {c["name"]: c.get("freq_mhz") for c in synth.get("clocks") or []}}


def met(target: dict, m: dict) -> bool | None:
    """The target against a measurement; None: not measured."""
    v = m.get(target["metric"])
    if v is None:
        return None
    return v >= target["limit"] if target["op"] == ">=" else v <= target["limit"]


def judge(targets: list[dict], m: dict) -> list[dict]:
    return [{**t, "value": m.get(t["metric"]), "met": met(t, m)} for t in targets]


def missed(targets: list[dict], m: dict, hard_only: bool = False) -> list[dict]:
    return [t for t in judge(targets, m) if t["met"] is False and (t.get("hard", True) or not hard_only)]


def gain_pct(metric: str, before: dict, after: dict) -> float | None:
    """How much better `after` is, in % of `before` (negative: worse)."""
    a, b = before.get(metric), after.get(metric)
    if a is None or b is None or not a:
        return None
    return (b - a) / abs(a) * 100 * METRICS[metric][2]


def outcome(mode: str, targets: list[dict], before: dict, after: dict) -> dict:
    """What a round did: {"result": met | improved | mixed | worse | no_change, "why", "broken": targets met before and not now}.
    Mode A looks at the metrics of the missed targets; mode B at all three, with the hard targets as limits."""
    gains = {k: gain_pct(k, before, after) for k in MAIN}
    up = [k for k, g in gains.items() if g is not None and g > NOISE_PCT]
    down = [k for k, g in gains.items() if g is not None and g < -NOISE_PCT]
    key = lambda t: (t["id"], t["metric"], t["limit"])  # noqa: E731 (one requirement may limit two metrics)
    was = {key(t): t["met"] for t in judge(targets, before)}
    broken = [t["id"] for t in missed(targets, after, hard_only=True) if was.get(key(t)) is not False]
    say = lambda ks: ", ".join(f"{METRICS[k][0]} {gains[k] * METRICS[k][2]:+.1f}%" for k in ks)  # noqa: E731 (the metric's own change: power +2% is worse)
    why = "; ".join(x for x in (f"no longer met: {', '.join(broken)}" if broken else "", f"better: {say(up)}" if up else "", f"worse: {say(down)}" if down else "") if x)
    if broken:
        result = "worse"
    elif mode == "A" and not missed(targets, after):
        result = "met"
    else:
        if mode == "A":
            axes = {METRICS[t["metric"]][3] for t in missed(targets, before)}
            up, down = ([k for k in ks if AXIS_OF[k] in axes] for ks in (up, down))
        result = "mixed" if up and down else "improved" if up else "worse" if down else "no_change"
    return {"result": result, "why": why or "no measurable change", "broken": broken, "gains": {k: None if g is None else round(g, 2) for k, g in gains.items()}}


def predict(before: dict, proposals: list[dict]) -> dict:
    """{metric: [low, high]} after `proposals` together. Effects are % changes of the metric; combined as factors, so it is an estimate."""
    out = {}
    for k in MAIN:
        lo = hi = before.get(k)
        if lo is None:
            continue
        for p in proposals:
            for e in p.get("effects") or []:
                if e["metric"] == k:
                    lo, hi = lo * (1 + e["low_pct"] / 100), hi * (1 + e["high_pct"] / 100)
        out[k] = [round(lo, 3), round(hi, 3)]
    return out


def show(metric: str, v) -> str:
    if v is None:
        return "—"
    return f"{v:,.2f}" if abs(v) < 100 else f"{v:,.1f}" if abs(v) < 10_000 else f"{v:,.0f}"


def target_text(t: dict) -> str:
    title, unit = METRICS[t["metric"]][:2]
    return f"{title} {'≥' if t['op'] == '>=' else '≤'} {show(t['metric'], t['limit'])} {unit}"
