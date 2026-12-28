"""Strict planning (`tb.rigor: strict`, docs/spec/dv-flow.md "Strict planning"): the plan's quality is carried by checks, not by the model.

Every claim of a plan row and every n/a cell quotes the spec, and code checks the quote is in the spec (or in the user's answers); every number
of an expected value is in its quote, its stimulus, its requirements or the parameters, or is a formula over them that code computes; each test
is then checked by small fresh verifier calls (a yes / no checklist per row, a majority of `tb.verify_votes`). What fails goes back to the
test's group and is checked again while a round still fixes something. A weaker model takes more rounds; it does not get a weaker plan.
"""

from __future__ import annotations

import ast
import operator
import re

from pydantic import BaseModel, Field

# -- quotes ------------------------------------------------------------------------------------------------------------------------------

_MARK = re.compile(r"[`*_#>|]+")
_SPACE = re.compile(r"\s+")
_QUOTES = str.maketrans({"“": '"', "”": '"', "‘": "'", "’": "'", "–": "-", "—": "-", "−": "-", " ": " "})
MIN_QUOTE = 12  # characters of a quote (or of each part of a quote cut with "…"): shorter ones prove nothing


def norm_text(s: str) -> str:
    """For quote matching: lower case, no markdown marks, one space, plain quotes and dashes."""
    return _SPACE.sub(" ", _MARK.sub(" ", (s or "").translate(_QUOTES).lower())).strip()


def too_short(quote: str) -> bool:
    """A quote with too few characters to look for in the spec (`o_prdata=0`): nothing can be said about it."""
    parts = [norm_text(p) for p in re.split(r"…|\.\.\.", (quote or "").strip().strip('"').strip())]
    return 0 < sum(map(len, parts)) < MIN_QUOTE


def quote_problem(quote: str, corpus: str) -> str | None:
    """None when `quote` is in the (normalised) corpus; a part cut out with "…" / "..." may be skipped, each part must be there, in order."""
    q = (quote or "").strip().strip('"').strip()
    if not q:
        return "no spec quote"
    parts = [norm_text(p) for p in re.split(r"…|\.\.\.", q)]
    parts = [p for p in parts if p]
    if not parts or sum(map(len, parts)) < MIN_QUOTE:
        return f"the spec quote is too short to check: \"{q[:80]}\""
    at = 0
    for p in parts:
        i = corpus.find(p, at)
        if i < 0:
            return f"the spec quote is not in the spec (copy the sentence exactly): \"{q[:120]}\""
        at = i + len(p)
    return None


# -- numbers and formulas ------------------------------------------------------------------------------------------------------------

_VLOG = re.compile(r"\b\d*'[sS]?([bBoOdDhH])([0-9a-fA-F_]+)\b")
_HEX = re.compile(r"\b0[xX][0-9a-fA-F_]+\b")
_BIN = re.compile(r"\b0[bB][01_]+\b")
_DEC = re.compile(r"(?<![\w.'])\d+(?![\w'])")
_IDS = re.compile(r"\b[A-Za-z]+-\d+\b")  # (TC-057, REQ-054, ASM-025: names, not values)
FREE = {0, 1}  # numbers any expected value may use (a flag set / clear, "one" of something)


def _vlog_value(base: str, digits: str) -> int | None:
    try:
        return int(digits.replace("_", ""), {"b": 2, "o": 8, "d": 10, "h": 16}[base.lower()])
    except ValueError:
        return None


def tokens(text: str) -> dict[int, str]:
    """The integer values written in `text`, each with how it was written: decimal, 0x / 0b, Verilog sized literals (8'h80: 128, its width is
    not a value); ids (TC-057, REQ-054) and names (x5, e8) are not values."""
    t = _IDS.sub(" ", text or "")
    out: dict[int, str] = {}
    for m in _VLOG.finditer(t):
        v = _vlog_value(m.group(1), m.group(2))
        if v is not None:
            out.setdefault(v, m.group(0))
    t = _VLOG.sub(" ", t)
    for m in _HEX.finditer(t):
        out.setdefault(int(m.group(0).replace("_", ""), 16), m.group(0))
    t = _HEX.sub(" ", t)
    for m in _BIN.finditer(t):
        out.setdefault(int(m.group(0).replace("_", ""), 2), m.group(0))
    t = _BIN.sub(" ", t)
    for m in _DEC.finditer(t):
        out.setdefault(int(m.group(0)), m.group(0))
    return out


def numbers(text: str) -> set[int]:
    return set(tokens(text))


def param_values(params: dict[str, str]) -> dict[str, int]:
    """The parameters that are numbers (128, 0x80, 32'h80, true / false)."""
    out: dict[str, int] = {}
    for k, v in (params or {}).items():
        s = str(v).strip()
        if s.lower() in ("true", "false"):
            out[k] = int(s.lower() == "true")
            continue
        m = _VLOG.fullmatch(s) or re.fullmatch(r"\d*'[sS]?([bBoOdDhH])([0-9a-fA-F_]+)", s)
        if m:
            val = _vlog_value(m.group(1), m.group(2))
            if val is not None:
                out[k] = val
            continue
        try:
            out[k] = int(s.replace("_", ""), 0)
        except ValueError:
            pass
    return out


def _mask(x: int, bits: int) -> int:
    return x & ((1 << bits) - 1)


def _sext(x: int, bits: int) -> int:
    x = _mask(x, bits)
    return x - (1 << bits) if x >> (bits - 1) & 1 else x


def _lane(x: int, bits: int, i: int) -> int:
    return _mask(x >> (bits * i), bits)


def _pack(bits: int, *lanes: int) -> int:
    return sum(_mask(v, bits) << (bits * i) for i, v in enumerate(lanes))


def _clog2(x: int) -> int:
    return max(0, (x - 1).bit_length())


FUNCS = {"min": min, "max": max, "abs": abs, "mask": _mask, "sext": _sext, "lane": _lane, "pack": _pack, "clog2": _clog2}
FORMULA_HELP = ("`{...}`: số nguyên, tham số, + - * // % ** << >> & | ^ ~, so sánh, `a if c else b`, và mask(x, bits), sext(x, bits), "
                "lane(x, bits, i) (lane i, lane 0 = bit thấp), pack(bits, l0, l1, …), clog2(x), min, max, abs")
_BIN_OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod,
            ast.Pow: operator.pow, ast.LShift: operator.lshift, ast.RShift: operator.rshift, ast.BitAnd: operator.and_, ast.BitOr: operator.or_,
            ast.BitXor: operator.xor, ast.Div: operator.floordiv}
_CMP = {ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt, ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge}


class FormulaError(ValueError):
    pass


MAX_BITS = 4096  # the largest number a formula may make (a wide vector register's value; more is a mistake, not a test value)
_WIDTH_ARG = {"mask": 1, "sext": 1, "lane": 1, "pack": 0}  # (which argument is a bit width)
_SIGNATURE = {"mask": "mask(x, bits)", "sext": "sext(x, bits)", "lane": "lane(x, bits, i)", "pack": "pack(bits, l0, l1, …): the width first"}


def _small(v: int, n: ast.AST) -> int:
    if abs(v).bit_length() > MAX_BITS:
        raise FormulaError(f"too large: {ast.unparse(n)} (at most {MAX_BITS} bits)")
    return v


def evaluate(expr: str, names: dict[str, int]) -> int:
    """An integer formula over the parameters (no other names, no calls but FUNCS): code's arithmetic, never the model's."""
    src = _VLOG.sub(lambda m: str(_vlog_value(m.group(1), m.group(2))), expr.strip())
    try:
        tree = ast.parse(src, mode="eval")
    except SyntaxError as exc:
        raise FormulaError(f"not a formula: {expr}") from exc

    def ev(n: ast.AST) -> int:
        if isinstance(n, ast.Expression):
            return ev(n.body)
        if isinstance(n, ast.Constant) and isinstance(n.value, (int, bool)):
            return int(n.value)
        if isinstance(n, ast.Name):
            if n.id not in names:
                raise FormulaError(f"unknown name {n.id} (only the parameters: {', '.join(sorted(names)) or 'none'})")
            return names[n.id]
        if isinstance(n, ast.BinOp) and type(n.op) in _BIN_OPS:
            a, b = ev(n.left), ev(n.right)
            # (sizes checked before the operation: a model's `pack(0xFFFFFFFF, …)` is a 4-billion-bit number, and the run is killed for memory)
            if isinstance(n.op, ast.Pow) and (b > MAX_BITS or (b > 0 and max(1, abs(a).bit_length()) * b > MAX_BITS + b)):
                raise FormulaError(f"too large: {ast.unparse(n)} (at most {MAX_BITS} bits)")
            if isinstance(n.op, ast.LShift) and (b < 0 or abs(a).bit_length() + b > MAX_BITS):
                raise FormulaError(f"shift too large: {ast.unparse(n)} (at most {MAX_BITS} bits)")
            if isinstance(n.op, ast.RShift) and b < 0:
                raise FormulaError(f"negative shift: {ast.unparse(n)}")
            if isinstance(n.op, ast.Mult) and abs(a).bit_length() + abs(b).bit_length() > MAX_BITS:
                raise FormulaError(f"too large: {ast.unparse(n)} (at most {MAX_BITS} bits)")
            if isinstance(n.op, (ast.FloorDiv, ast.Div, ast.Mod)) and b == 0:
                raise FormulaError("division by zero")
            return _small(int(_BIN_OPS[type(n.op)](a, b)), n)
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, (ast.USub, ast.UAdd, ast.Invert, ast.Not)):
            v = ev(n.operand)
            return {ast.USub: -v, ast.UAdd: v, ast.Invert: ~v, ast.Not: int(not v)}[type(n.op)]
        if isinstance(n, ast.Compare) and len(n.ops) == 1 and type(n.ops[0]) in _CMP:
            return int(_CMP[type(n.ops[0])](ev(n.left), ev(n.comparators[0])))
        if isinstance(n, ast.IfExp):
            return ev(n.body) if ev(n.test) else ev(n.orelse)
        if isinstance(n, ast.BoolOp):
            vals = [ev(v) for v in n.values]
            return int(all(vals) if isinstance(n.op, ast.And) else any(vals))
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in FUNCS and not n.keywords:
            args = [ev(a) for a in n.args]
            if n.func.id in _WIDTH_ARG and len(args) > _WIDTH_ARG[n.func.id]:
                w = args[_WIDTH_ARG[n.func.id]]
                lanes = len(args) - 1 if n.func.id == "pack" else (args[2] + 1 if n.func.id == "lane" and len(args) > 2 else 1)
                if not 0 < w <= MAX_BITS or w * max(1, lanes) > MAX_BITS:
                    raise FormulaError(f"{n.func.id}(): width {w} not in 1..{MAX_BITS} — {_SIGNATURE[n.func.id]}")
            try:
                return _small(int(FUNCS[n.func.id](*args)), n)
            except (TypeError, ValueError) as exc:
                raise FormulaError(f"{n.func.id}(): {exc}") from exc
        raise FormulaError(f"not allowed in a formula: {ast.unparse(n) if hasattr(ast, 'unparse') else type(n).__name__}")

    return ev(tree)


_BRACE = re.compile(r"\{([^{}]+)\}")
_DONE = re.compile(r"(-?0[xX][0-9a-fA-F_]+|-?\d+) \(= ([^()]*(?:\([^()]*\)[^()]*)*)\)")


def _fmt(v: int, like: str) -> str:
    return (f"0x{v:x}" if v >= 0 else f"-0x{-v:x}") if "0x" in like.lower() or abs(v) >= 256 else str(v)


def resolve(expect: str, names: dict[str, int]) -> tuple[str, list[str], set[int]]:
    """`{formula}` in an expected value becomes `<value> (= formula)`, computed by code; a `<value> (= formula)` already there is checked and its
    value corrected. Returns the text, the formula errors, and the values the formulas gave (allowed numbers)."""
    errors: list[str] = []
    given: set[int] = set()

    def done(m: re.Match) -> str:
        try:
            v = evaluate(m.group(2), names)
        except FormulaError as exc:
            errors.append(str(exc))
            return m.group(0)
        given.add(v)
        return f"{_fmt(v, m.group(1))} (= {m.group(2)})"

    def brace(m: re.Match) -> str:
        try:
            v = evaluate(m.group(1), names)
        except FormulaError as exc:
            errors.append(str(exc))
            return m.group(0)
        given.add(v)
        return f"{_fmt(v, m.group(1))} (= {m.group(1).strip()})"

    text = _DONE.sub(done, expect or "")
    text = _BRACE.sub(brace, text)
    return text, errors, given


def _without_formulas(text: str) -> str:
    return _BRACE.sub(" ", _DONE.sub(" ", text or ""))


# -- the plan's checks ----------------------------------------------------------------------------------------------------------------

def row_problems(row: dict, *, corpus: str, names: dict[str, int], context_numbers: set[int]) -> list[str]:
    """One case row: its quote is in the spec, its formulas compute, every number of its expected value has a source. Rewrites `expect` (the
    formulas' values, by code). `context_numbers`: the numbers of the test's requirements and of the parameters."""
    out: list[str] = []
    q = quote_problem(row.get("spec_quote", ""), corpus)
    if q:
        out.append(q)
    text, errors, given = resolve(row.get("expect", ""), names)
    row["expect"] = text
    out += [f"formula: {e}" for e in errors]
    # (a quote that is not in the spec gives no number)
    allowed = FREE | given | context_numbers | (set() if q else numbers(row.get("spec_quote", ""))) | numbers(row.get("stimulus", ""))
    written = tokens(_without_formulas(text))
    stray = sorted(set(written) - allowed)
    if stray:
        out.append("the expected value has number(s) " + ", ".join(written[v] for v in stray[:6])
                   + " that are in neither the quote, the stimulus, the requirement nor a parameter: quote the spec sentence that gives "
                   "them, or write them as a {formula} over the parameters / the stimulus' values (code computes it)")
    return out


def plan_problems(cases: list[dict], groups: list[dict], *, corpus: str, params: dict[str, str], req_text: dict[str, str]
                  ) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """Code's checks of a strict plan: per test, its rows' problems (`TC-001 c2: …`); per group, its n/a cells without a spec quote — these are
    taken out of the group (the cell is missing again) and said why. Rewrites the rows' formulas to their values."""
    names = param_values(params)
    pnums = set(names.values())
    by_tc: dict[str, list[str]] = {}
    for c in cases:
        ctx_nums = pnums | {n for r in c.get("req_ids") or [] for n in numbers(req_text.get(r, ""))}
        for r in c.get("rows") or []:
            for p in row_problems(r, corpus=corpus, names=names, context_numbers=ctx_nums):
                by_tc.setdefault(c["tc_id"], []).append(f"{c['tc_id']} {r.get('id', '')}: {p}")
    by_group: dict[str, list[str]] = {}
    for g in groups:
        keep = []
        for n in g.get("not_applicable") or []:
            p = quote_problem(n.get("spec_quote", ""), corpus)
            if p:
                by_group.setdefault(g["name"], []).append(
                    f"n/a {n.get('function') or '(group)'}: {n.get('kind')} rejected — {p}; plan the cell, or give the n/a again with the spec "
                    f"sentence that makes it unneeded (was: {n.get('reason', '')[:100]})")
            else:
                keep.append(n)
        g["not_applicable"] = keep
    return by_tc, by_group


def corpus_of(texts: list[str]) -> str:
    return norm_text("\n".join(texts))


# -- the verifier --------------------------------------------------------------------------------------------------------------------

class RowVerdict(BaseModel):
    id: str = Field(description="The case row's id (c1, c2, …)")
    supported: bool = Field(description="true: the quote and the spec give exactly this expected value for this stimulus (false: the spec says "
                            "otherwise, or does not say it)")
    can_fail: bool = Field(description="true: a real DUT bug in this function makes this check fail (false: it passes on any DUT)")
    complete: bool = Field(description="true: the stimulus fixes everything the expected value depends on (false: a value, a setting, an order "
                           "is left open, so a correct DUT could show something else)")
    problem: str = Field("", description="When any is false: what is wrong, concretely (the spec sentence it contradicts, the missing input)")


class TbVerdict(BaseModel):
    rows: list[RowVerdict] = Field(default_factory=list, description="One verdict per case row of the test, in order")
    failure_modes_ok: bool = Field(True, description="true: every failure mode is a bug some legal input shows, and some row's check sees it")
    problem: str = Field("", description="When failure_modes_ok is false, or the test as a whole is wrong: what, concretely")


def verdict_problems(tc_id: str, votes: list[TbVerdict | None]) -> list[str]:
    """The problems a majority of the votes found (a row flagged by most votes; the test flagged by most). A vote that did not answer counts
    as clean: a stage that fails is not a finding."""
    got = [v for v in votes if v is not None]
    if not got:
        return []
    need = len(votes) // 2 + 1
    flags: dict[str, list[str]] = {}
    for v in got:
        for r in v.rows:
            if not (r.supported and r.can_fail and r.complete):
                what = [w for w, ok in (("not supported by the spec", r.supported), ("cannot fail", r.can_fail),
                                        ("stimulus incomplete", r.complete)) if not ok]
                flags.setdefault(r.id, []).append(f"{', '.join(what)}: {r.problem}".strip(": "))
    out = [f"{tc_id} {rid}: {msgs[0]}" for rid, msgs in flags.items() if len(msgs) >= need]
    test = [v.problem or "failure modes" for v in got if not v.failure_modes_ok]
    if len(test) >= need:
        out.append(f"{tc_id}: {test[0]}")
    return out


def votes_agree(a: TbVerdict | None, b: TbVerdict | None) -> bool:
    """Two votes that flag the same rows (and the test the same way): a third vote would change nothing."""
    def flagged(v: TbVerdict | None) -> tuple[frozenset[str], bool]:
        if v is None:
            return frozenset(), True
        return frozenset(r.id for r in v.rows if not (r.supported and r.can_fail and r.complete)), v.failure_modes_ok
    return flagged(a) == flagged(b)


def pieces(lines: list[str], size: int, key=None) -> list[list[str]]:
    """`lines` in pieces of about `size`; lines with the same key (a test's problems) stay in one piece (two pieces never edit one test)."""
    if key is None:
        return [lines[i:i + size] for i in range(0, len(lines), size)] or []
    out: list[list[str]] = []
    cur: list[str] = []
    last = object()
    for ln in lines:
        k = key(ln)
        if cur and len(cur) >= size and k != last:
            out.append(cur)
            cur = []
        cur.append(ln)
        last = k
    if cur:
        out.append(cur)
    return out


def tc_of(line: str) -> str:
    m = re.match(r"(TC-\d+)", line)
    return m.group(1) if m else ""
